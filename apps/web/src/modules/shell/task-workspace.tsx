import { describeStatus, sessionStatus } from "@corral/client/agent-status";
import type { CorralClient } from "@corral/client/corral-client";
import { describeSessionState } from "@corral/client/session-state";
import { describeError } from "@corral/client/rpc-errors";
import type { ActionId, ResolvedKeymap } from "@corral/client/resolve-keymap";
import { sessionLabels } from "@corral/client/session-labels";
import type { ClientConfig, LaunchProfile } from "@corral/protocol/config";
import type { AgentKind, Session, Task, TerminalInfo, TerminalSize } from "@corral/protocol/rpc";
import type { ChatUserMessage } from "@corral/protocol/chat";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ADD_SESSION_SELECTOR, requestAreaFocus } from "../../common/focus/index.ts";
import {
  DropdownMenuItem,
  IconButton,
  VisualTabPanel,
  VisualWorkspaceGroups,
  toast,
  type VisualTabItem,
} from "../../common/ui/index.ts";
import {
  chatTranscriptStore,
  reconcileTranscriptMemory,
  terminalRecovery,
  useChatSession,
  useChatTurn,
  visibleUserText,
  type ChatFiles,
  type ChatSessionHandle,
  type ChatTranscriptStore,
  type StagedProviderSwitch,
} from "../chat/index.ts";
import {
  actionAvailability as availabilityOf,
  bindingOf,
  type ActionAvailability,
} from "../keymap/index.ts";
import { describeLaunchError } from "../sessions/index.ts";
import { TerminalView } from "../terminal/index.ts";
import { useChatDrafts } from "./use-chat-drafts.ts";
import { useCompanionSplit, useTaskTabLayout } from "./use-task-tabs.ts";
import { useTaskShortcuts } from "./use-task-shortcuts.ts";
import { useTaskTabActions } from "./use-task-tab-actions.ts";
import {
  activeTab,
  addTab,
  tabId,
  tabNumber,
  tabsInGroup,
  focusGroup as focusLayoutGroup,
  type TaskTabGroup,
} from "./task-tabs.ts";
import { TaskDialogs, type DialogOrigin, type DialogState } from "./task-dialogs.tsx";
import { TaskSessionSurface } from "./task-session-surface.tsx";
import { TaskTabStrip, terminalLabel } from "./task-tab-strip.tsx";

const DEFAULT_SIZE: TerminalSize = { cols: 80, rows: 24 };
const MAIN_PANE_ID = "task-main-pane";
const COMPANION_PANE_ID = "task-companion-pane";

/** One group's strip and panel; the pane's content is rendered by the working area. */
function TaskGroupPane({
  id,
  labelledBy,
  top,
  bottom,
  children,
}: {
  id: string;
  labelledBy: string | undefined;
  top: ReactNode;
  bottom: ReactNode;
  children: ReactNode;
}) {
  return (
    <>
      {top}
      <VisualTabPanel id={id} labelledBy={labelledBy} fill>
        <div className="visual-workspace-pane">{children}</div>
      </VisualTabPanel>
      {bottom}
    </>
  );
}

export interface TaskWorkspaceController {
  notice: ReactNode;
  draftStorageFailed: boolean;
  main: ReactNode;
  dialogs: ReactNode;
  prefix: { bindings: Readonly<Record<string, string>>; onAction: (action: string) => void };
  prefixEnabled: boolean;
  /** What the palette and a refused chord say about the actions this controller dispatches. */
  actionAvailability: Readonly<Partial<Record<ActionId, ActionAvailability>>>;
}

/** The task's sessions, its device-local layout and every pane the working area mounts. */
export function useTaskWorkspace({
  client,
  task,
  sessions,
  terminals,
  terminalsLoaded,
  config,
  keymap,
  profiles,
  drivers,
  capabilitiesReady,
  capabilitiesFailed,
  retryCapabilities,
  position,
  active,
  onForkedTask,
  reveal,
}: {
  client: CorralClient;
  task: Task | undefined;
  sessions: readonly Session[];
  terminals: readonly TerminalInfo[];
  /** False until `terminals.watch` has answered once, so cleanup never drops a tab on an empty first list. */
  terminalsLoaded: boolean;
  config: ClientConfig;
  keymap: ResolvedKeymap;
  profiles: readonly LaunchProfile[];
  drivers: readonly {
    kind: AgentKind;
    followUp: boolean;
    modelSwitch: boolean;
    modelRefresh?: boolean | undefined;
    reasoningLevels: boolean;
    variants?: boolean | undefined;
  }[];
  capabilitiesReady: boolean;
  /** The latest capabilities question failed; `drivers` may then be an earlier answer. */
  capabilitiesFailed: boolean;
  retryCapabilities: () => void;
  position: "top" | "bottom";
  active: boolean;
  /** A fork finished; the shell selects the new task and its staged session. */
  onForkedTask?: ((task: Task) => void) | undefined;
  /** A search hit to open and reveal, when it belongs to this task. */
  reveal?:
    | {
        readonly taskId: string;
        readonly sessionId: string;
        readonly subagentId: string | null;
        readonly itemId: string;
        readonly seq: number;
        readonly nonce: number;
      }
    | undefined;
}): TaskWorkspaceController {
  const ofTask = useMemo(
    () => (task === undefined ? [] : sessions.filter((session) => session.taskId === task.id)),
    [sessions, task],
  );
  const { layout, change, changeFor } = useTaskTabLayout(task, sessions);
  const taskId = task?.id;
  // Dialogs and async actions belong to their original task, even after the route changes.
  const taskIdRef = useRef(taskId);
  useLayoutEffect(() => {
    taskIdRef.current = taskId;
  }, [taskId]);
  const focusGroup = layout?.focused ?? "main";
  const setFocusGroup = useCallback(
    (group: TaskTabGroup) => change((current) => focusLayoutGroup(current, group)),
    [change],
  );
  const chatDrafts = useChatDrafts();
  const [stagedSwitches, setStagedSwitches] = useState<ReadonlyMap<string, StagedProviderSwitch>>(
    () => new Map(),
  );
  const setStagedSwitch = useCallback((sessionId: string, next: StagedProviderSwitch | null) => {
    setStagedSwitches((previous) => {
      const updated = new Map(previous);
      if (next === null) updated.delete(sessionId);
      else updated.set(sessionId, next);
      return updated;
    });
  }, []);
  // Send attempts outlive the mounted composer and a reload: the recovery store persists them
  // beside drafts from a previous conversation binding.
  const terminalSubmissionActions = useMemo(
    () => ({
      add: (submission: {
        id: string;
        sessionId: string;
        binding: string;
        text: string;
        state: "pending" | "uncertain" | "refused";
        note: string;
      }) => terminalRecovery.addAttempt(submission),
      update: (
        id: string,
        patch: Partial<{ state: "pending" | "uncertain" | "refused"; note: string }>,
      ) => terminalRecovery.updateAttempt(id, patch),
      remove: (id: string) => terminalRecovery.remove(id),
    }),
    [],
  );
  // Scroll offset and open folds per session, beside the draft: a tab switch unmounts the pane.
  const [transcriptMemory, setTranscriptMemory] = useState<
    ReadonlyMap<string, ChatTranscriptStore>
  >(() => new Map());
  const sessionIds = new Set(sessions.map((session) => session.id));
  const memories = reconcileTranscriptMemory(transcriptMemory, sessionIds);
  if (memories !== transcriptMemory) setTranscriptMemory(memories);
  const [dialogState, setDialogState] = useState<
    { taskId: string | undefined; dialog: DialogState | undefined } | undefined
  >();
  const dialog =
    dialogState !== undefined && dialogState.taskId === taskId ? dialogState.dialog : undefined;
  const setDialog = useCallback(
    (next: DialogState | undefined) => setDialogState({ taskId: taskIdRef.current, dialog: next }),
    [],
  );
  const [failureState, setFailureState] = useState<
    { taskId: string | undefined; message: string } | undefined
  >();
  const taskFailure = failureState?.taskId === taskId ? failureState : undefined;
  const failure = taskFailure?.message;
  const setFailure = useCallback(
    (message: string | undefined) =>
      setFailureState(message === undefined ? undefined : { taskId: taskIdRef.current, message }),
    [],
  );
  const fitSize = useRef<TerminalSize>(DEFAULT_SIZE);
  const mainModelAnchor = useRef<HTMLButtonElement>(null);
  const mainReasoningAnchor = useRef<HTMLButtonElement>(null);
  const companionModelAnchor = useRef<HTMLButtonElement>(null);
  const companionReasoningAnchor = useRef<HTMLButtonElement>(null);

  const sessionById = useMemo(
    () => new Map(ofTask.map((session) => [session.id, session])),
    [ofTask],
  );
  const terminalById = useMemo(
    () => new Map(terminals.map((terminal) => [terminal.id, terminal])),
    [terminals],
  );
  const labels = useMemo(
    () =>
      sessionLabels(
        ofTask,
        new Map(Object.entries(config.acpAgents).map(([id, agent]) => [id, agent.label] as const)),
      ),
    [config.acpAgents, ofTask],
  );
  const mainTab = layout === undefined ? undefined : activeTab(layout, "main");
  const companionTab = layout === undefined ? undefined : activeTab(layout, "companion");
  const mainSession =
    mainTab?.kind === "session" ? sessionById.get(mainTab.sessionId ?? "") : undefined;
  const companionSession =
    companionTab?.kind === "session" ? sessionById.get(companionTab.sessionId ?? "") : undefined;
  const mainTerminal =
    mainTab?.kind === "terminal" ? terminalById.get(mainTab.terminalId ?? "") : undefined;
  const companionTerminal =
    companionTab?.kind === "terminal" ? terminalById.get(companionTab.terminalId ?? "") : undefined;
  const mainChat = useChatSession(client, mainSession);
  const companionChat = useChatSession(client, companionSession);
  const actionGroup = focusGroup;
  const focusedSession = actionGroup === "main" ? mainSession : companionSession;
  const focusedChat = actionGroup === "main" ? mainChat : companionChat;
  const focusedTab = layout === undefined ? undefined : activeTab(layout, focusGroup);
  const focusedTurn = useChatTurn(focusedChat?.store);

  const revealForTask = reveal !== undefined && task?.id === reveal.taskId ? reveal : undefined;
  // A search hit may name a session that is not on screen; opening its tab keeps the jump one
  // action from the palette rather than asking the user to find the conversation first.
  useEffect(() => {
    if (revealForTask === undefined || layout === undefined || task === undefined) return;
    changeFor({ id: task.id, primarySessionId: task.primarySessionId }, (current) =>
      addTab(current, {
        kind: "session",
        sessionId: revealForTask.sessionId,
        group: current.focused,
      }),
    );
  }, [changeFor, layout, revealForTask, task]);
  // A hit inside a provider-native or Corral-managed child opens that conversation; the reveal
  // then loads its own window, because the child has a separate `chat_scopes` generation. A root
  // hit closes an open child so the item it names is actually on screen.
  useEffect(() => {
    if (revealForTask === undefined) return;
    const chat =
      revealForTask.sessionId === mainSession?.id
        ? mainChat
        : revealForTask.sessionId === companionSession?.id
          ? companionChat
          : undefined;
    if (revealForTask.subagentId === null) chat?.closeSubagent();
    else chat?.openSubagent(revealForTask.subagentId);
  }, [companionChat, companionSession?.id, mainChat, mainSession?.id, revealForTask]);

  const chatFor = (session: Session | undefined) =>
    session === undefined
      ? undefined
      : session.id === mainSession?.id
        ? mainChat
        : session.id === companionSession?.id
          ? companionChat
          : undefined;
  const chatTurnOf = (session: Session) =>
    chatFor(session)?.store.getSnapshot().state.turn ?? "idle";

  const report = useCallback(
    (error: unknown) => {
      setFailure(describeLaunchError(error) ?? describeError(error));
    },
    [setFailure],
  );

  const rememberFitSize = useCallback((size: TerminalSize) => {
    fitSize.current = size;
  }, []);

  // One request per action, through the shell's focus controller: the pane's input, a named tab,
  // or the group's Add control. The controller retries until React commits and gives up on input.
  const focusPane = useCallback((group: TaskTabGroup, tab?: string) => {
    requestAreaFocus({ area: group, prefer: "pane", tab });
  }, []);

  const focusTab = useCallback((id: string, group: TaskTabGroup) => {
    requestAreaFocus({ area: group, selector: `[data-tab-id="${CSS.escape(id)}"]` });
  }, []);

  const focusAddSession = useCallback((group: TaskTabGroup) => {
    requestAreaFocus({ area: group, selector: ADD_SESSION_SELECTOR });
  }, []);

  const tabActions = useTaskTabActions({
    client,
    task,
    sessions,
    ofTask,
    terminals,
    terminalsLoaded,
    layout,
    change,
    changeFor,
    focusGroup,
    setFocusGroup,
    focusPane,
    focusTab,
    focusAddSession,
    taskIdRef,
    setFailure,
    report,
    fitSize,
  });
  const { markPendingTerminal } = tabActions;

  // A chat link belongs to the session whose conversation wrote it: preview, read and the editor
  // use that session's launch directory, never the task's current (possibly attached) checkout.
  const chatFilesBySession = useMemo(() => {
    const bySession = new Map<string, ChatFiles>();
    if (task === undefined) return bySession;
    const owner = { id: task.id, primarySessionId: task.primarySessionId };
    for (const session of [mainSession, companionSession]) {
      if (session === undefined) continue;
      const scope = { sessionId: session.id };
      // oxlint-disable-next-line react/refs -- the refs are read by these callbacks when the user acts, not while rendering
      bySession.set(session.id, {
        resolve: async (paths) =>
          (await client.connection.api.files.resolve({ scope, paths: [...paths] })).results,
        read: (path) => client.connection.api.files.read({ scope, path }),
        open: async (path, line, column) => {
          const opened = await client.connection.api.files.openEditor({
            scope,
            path,
            size: fitSize.current,
            ...(line === undefined ? {} : { line }),
            ...(column === undefined ? {} : { column }),
          });
          markPendingTerminal(opened.terminalId);
          changeFor(owner, (current) =>
            addTab(current, {
              kind: "terminal",
              terminalId: opened.terminalId,
              group: current.focused,
            }),
          );
        },
      });
    }
    return bySession;
  }, [changeFor, client, mainSession, companionSession, markPendingTerminal, task]);

  const focusSessionPane = useCallback(
    (session: Session) => {
      focusPane(session.id === companionSession?.id ? "companion" : "main");
    },
    [companionSession, focusPane],
  );

  const restartSession = useCallback(
    async (session: Session) => {
      setFailure(undefined);
      try {
        await client.connection.api.sessions.restart({
          id: session.id,
          size: fitSize.current,
        });
        focusPane(session.id === companionSession?.id ? "companion" : "main");
      } catch (error) {
        report(error);
      }
    },
    [client, companionSession, focusPane, report, setFailure],
  );

  const changeFirstTurnTarget = useCallback(
    (session: Session) => {
      setFailure(undefined);
      setDialog({ kind: "first-turn-target", session });
    },
    [setDialog, setFailure],
  );

  const reloadSession = useCallback(
    async (session: Session) => {
      setFailure(undefined);
      try {
        const result = await client.connection.api.chat.reload({ sessionId: session.id });
        const chat =
          session.id === mainSession?.id
            ? mainChat
            : session.id === companionSession?.id
              ? companionChat
              : undefined;
        chat?.refresh();
        if (result.status === "diverged") {
          toast.add({
            title:
              "Reloaded the agent, but its history diverged from Corral's saved timeline. Corral kept its timeline.",
          });
        }
      } catch (error) {
        report(error);
      }
    },
    [client, companionChat, companionSession, mainChat, mainSession, report, setFailure],
  );

  const abort = useCallback(async () => {
    if (focusedChat === undefined) return;
    setFailure(undefined);
    try {
      await focusedChat.abort();
    } catch (error) {
      report(error);
    }
  }, [focusedChat, report, setFailure]);

  /**
   * The `seq` and scope epoch a message row needs for a branch. The client's timeline carries item
   * ids but not sequence numbers, and both procedures take the number the server assigned.
   */
  const branchPosition = useCallback(
    async (sessionId: string, itemId: string) => {
      const page = await client.connection.api.chat.history({ sessionId, limit: 100 });
      const index = page.items.findIndex((entry) => entry.item.id === itemId);
      if (index === -1) throw new Error("This message is no longer part of the conversation.");
      return {
        seq: page.items[index]!.seq,
        previousSeq: page.items[index - 1]?.seq ?? 0,
        epoch: page.epoch,
      };
    },
    [client],
  );

  const forkMessage = useCallback(
    async (session: Session, chat: ChatSessionHandle, item: ChatUserMessage) => {
      setFailure(undefined);
      try {
        const branch = await branchPosition(session.id, item.id);
        const output = await chat.fork(
          branch.seq,
          branch.epoch,
          task === undefined ? undefined : `${task.title} (fork)`,
        );
        onForkedTask?.(output.task);
      } catch (error) {
        report(error);
      }
    },
    [branchPosition, onForkedTask, report, setFailure, task],
  );

  const requestRewind = useCallback(
    async (session: Session, item: ChatUserMessage) => {
      setFailure(undefined);
      try {
        const branch = await branchPosition(session.id, item.id);
        setDialog({
          kind: "chat-rewind",
          session,
          keepUpToSeq: branch.previousSeq,
          epoch: branch.epoch,
          prompt: visibleUserText(item.text),
        });
      } catch (error) {
        report(error);
      }
    },
    [branchPosition, report, setDialog, setFailure],
  );

  const confirmRewind = async (
    session: Session,
    keepUpToSeq: number,
    epoch: string,
    prompt: string,
  ) => {
    const chat = chatFor(session);
    setDialog(undefined);
    setFailure(undefined);
    try {
      await chat?.rewind(keepUpToSeq, epoch);
      await chat?.reloadTranscript();
      // The rolled-back prompt is offered for editing only into an empty composer, never over a
      // draft the user wrote after the message was sent.
      chatDrafts.change(session.id, (current) => (current === "" ? prompt : current));
    } catch (error) {
      report(error);
    }
  };

  const openModelPicker = useCallback(
    (session: Session | undefined) => {
      const chat =
        session === undefined
          ? undefined
          : session.id === mainSession?.id
            ? mainChat
            : session.id === companionSession?.id
              ? companionChat
              : undefined;
      if (session === undefined || chat === undefined) {
        setFailure("Only a running chat session has a model control.");
        return;
      }
      setDialog({ kind: "chat-model", session });
    },
    [companionChat, companionSession?.id, mainChat, mainSession?.id, setDialog, setFailure],
  );
  const openReasoningPicker = useCallback(
    (session: Session | undefined) => {
      const chat =
        session === undefined
          ? undefined
          : session.id === mainSession?.id
            ? mainChat
            : session.id === companionSession?.id
              ? companionChat
              : undefined;
      if (session === undefined || chat === undefined) {
        setFailure("Only a running chat session has a reasoning control.");
        return;
      }
      setDialog({ kind: "chat-reasoning", session });
    },
    [companionChat, companionSession?.id, mainChat, mainSession?.id, setDialog, setFailure],
  );

  const renameSession = useCallback(
    (session: Session, origin: DialogOrigin) => {
      setDialog({
        kind: "rename",
        target: {
          type: "session",
          id: session.id,
          name: labels.get(session.id) ?? session.kind,
          value: session.label ?? "",
        },
        origin,
      });
    },
    [labels, setDialog],
  );

  const hasTask = task !== undefined;
  const { prefix, actionAvailability } = useTaskShortcuts({
    keymap,
    hasTask,
    layout,
    focusGroup,
    focusedSession,
    focusedChat,
    focusedTurn,
    focusedTab,
    handlers: {
      newTerminal: () => void tabActions.startShell(),
      closeTab: tabActions.closeFocused,
      toggleCompanion: () => tabActions.toggleGroup(),
      moveTab: tabActions.move,
      focusCompanion: tabActions.focusCompanion,
      stepSession: tabActions.step,
      restartSession: () => {
        if (focusedSession !== undefined) void restartSession(focusedSession);
      },
      reloadSession: () => {
        if (focusedSession !== undefined) void reloadSession(focusedSession);
      },
      abortTurn: () => void abort(),
      changeModel: () => openModelPicker(focusedSession),
      changeReasoning: () => openReasoningPicker(focusedSession),
      renameSession: () => {
        if (focusedSession !== undefined) renameSession(focusedSession, "key");
      },
      selectSessionNumber: tabActions.selectNumber,
    },
  });

  const { companionWidth, companionLimits, resizeCompanion } = useCompanionSplit(layout, change);

  const mainHasTabs = layout !== undefined && tabsInGroup(layout, "main").length > 0;
  const companionHasTabs = layout !== undefined && tabsInGroup(layout, "companion").length > 0;
  const mainVisible = !companionHasTabs || (mainHasTabs && layout?.expanded !== "companion");
  const companionVisible = companionHasTabs && (!mainHasTabs || layout?.expanded !== "main");
  const autoFocusIn = (group: TaskTabGroup) =>
    focusGroup === group && (group === "main" ? mainVisible : companionVisible);
  const canChooseAgent =
    Object.values(config.agents).some((agent) => agent.enabled.value) ||
    Object.values(config.acpAgents).some((agent) => agent.enabled);
  const newTerminalBinding = bindingOf(keymap, "new-terminal");

  const sessionItems = (group: TaskTabGroup): VisualTabItem[] => {
    if (layout === undefined) return [];
    const paneId = group === "main" ? MAIN_PANE_ID : COMPANION_PANE_ID;
    return tabsInGroup(layout, group).flatMap((tab): VisualTabItem[] => {
      const id = tabId(tab);
      if (tab.kind === "session") {
        const session = sessionById.get(tab.sessionId ?? "");
        if (session === undefined) return [];
        const described = describeSessionState(session);
        const status = sessionStatus(session);
        const shown =
          described.badge === "failed" || session.state === "unresumable"
            ? {
                state: "error" as const,
                updatedAt: status?.updatedAt ?? session.createdAt,
                ...(status?.message === undefined ? {} : { message: status.message }),
              }
            : status;
        const label = labels.get(session.id) ?? session.kind;
        const badge = described.badge === undefined ? undefined : described.badge;
        const stateWord = badge ?? (shown === undefined ? undefined : describeStatus(shown));
        return [
          {
            id,
            kind: "session" as const,
            label,
            ariaLabel: [label, stateWord].filter(Boolean).join(" "),
            menuLabel: `Session actions for ${label}`,
            number: tabNumber(layout, id),
            agentKind: session.kind,
            status: shown,
            selected: layout.active[group] === id,
            canClose: session.id !== task?.primarySessionId,
            title: [label, described.badge, status?.message].filter(Boolean).join(" · "),
            paneId,
            menu: (
              <>
                {session.view === "chat" &&
                  session.kind !== "shell" &&
                  session.pendingFirstTurn == null && (
                    <DropdownMenuItem
                      availability={availabilityOf(
                        chatTurnOf(session) !== "working",
                        "The turn is still working.",
                      )}
                      onClick={() => void reloadSession(session)}
                    >
                      Reload agent
                    </DropdownMenuItem>
                  )}
                {session.state !== "running" && session.pendingFirstTurn == null && (
                  <DropdownMenuItem onClick={() => void restartSession(session)}>
                    {described.action ?? "Restart"} {label}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => renameSession(session, "menu")}>
                  Rename…
                </DropdownMenuItem>
                {session.id !== task?.primarySessionId && (
                  <DropdownMenuItem onClick={() => void tabActions.close(id)}>
                    Close tab
                  </DropdownMenuItem>
                )}
              </>
            ),
          },
        ];
      }
      if (tab.kind === "terminal") {
        const terminal =
          tab.terminalId === undefined ? undefined : terminalById.get(tab.terminalId);
        if (terminal === undefined) return [];
        const label = terminalLabel(terminal);
        return [
          {
            id,
            kind: "terminal" as const,
            label,
            menuLabel: `Terminal actions for ${label}`,
            selected: layout.active[group] === id,
            canClose: true,
            title: terminal.exit === null ? label : `${label} · exited`,
            paneId,
            menu: (
              <DropdownMenuItem onClick={() => void tabActions.close(id)}>
                Close terminal
              </DropdownMenuItem>
            ),
          },
        ];
      }
      return [
        {
          id,
          kind: "file" as const,
          label: tab.path ?? "",
          selected: layout.active[group] === id,
          canClose: true,
          paneId,
        },
      ];
    });
  };

  const addSessionControl = (group: TaskTabGroup) => (
    <IconButton
      size="chrome"
      label="Add session"
      icon="add"
      shortcut={
        newTerminalBinding === null
          ? undefined
          : { prefix: keymap.prefix, binding: newTerminalBinding }
      }
      onClick={() => void tabActions.startShell(group)}
    />
  );

  const strip = (group: TaskTabGroup) => {
    const selected = group === "main" ? mainSession : companionSession;
    const selectedTerminal =
      selected?.terminalId == null ? undefined : terminalById.get(selected.terminalId);
    const terminalChatOffered =
      selected !== undefined &&
      selected.kind === "opencode" &&
      selected.view === "terminal" &&
      selected.state === "running" &&
      selectedTerminal !== undefined &&
      selectedTerminal.exit === null;
    return (
      <TaskTabStrip
        group={group}
        position={position}
        items={sessionItems(group)}
        add={addSessionControl(group)}
        terminalChatOffered={terminalChatOffered}
        terminalChatShown={selected !== undefined && tabActions.terminalChats.has(selected.id)}
        onToggleTerminalChat={() => {
          if (selected !== undefined) tabActions.toggleTerminalChat(selected);
        }}
        canMaximize={mainHasTabs && companionHasTabs}
        expanded={layout?.expanded === group}
        onToggleGroup={() => tabActions.toggleGroup(group)}
        onSelect={tabActions.select}
        onClose={(id) => void tabActions.close(id)}
      />
    );
  };

  const sessionSurface = (session: Session, group: TaskTabGroup) => {
    const chat = chatFor(session);
    const terminal = session.terminalId === null ? undefined : terminalById.get(session.terminalId);
    return (
      <TaskSessionSurface
        key={session.id}
        client={client}
        session={session}
        autoFocus={autoFocusIn(group)}
        chat={chat}
        files={chatFilesBySession.get(session.id)}
        memory={memories.get(session.id) ?? chatTranscriptStore()}
        draft={chatDrafts.get(session.id)}
        onDraftChange={(update) => chatDrafts.change(session.id, update)}
        chatDrafts={chatDrafts}
        driver={drivers.find((candidate) => candidate.kind === session.kind)}
        sessionLabel={labels.get(session.id) ?? session.kind}
        canChooseAgent={canChooseAgent}
        stagedSwitch={stagedSwitches.get(session.id) ?? null}
        stagedProfiles={profiles}
        stagedAcpAgents={config.acpAgents}
        onCancelStagedSwitch={() => {
          setStagedSwitch(session.id, null);
          void client.connection.api.chat
            .stageSwitch({ sessionId: session.id, target: null })
            .catch(report);
        }}
        onRetryFirstTurn={() => {
          setFailure(undefined);
          void chat
            ?.retryFirstTurn()
            .then(() => focusSessionPane(session))
            .catch(report);
        }}
        onChangeFirstTurnTarget={() => changeFirstTurnTarget(session)}
        terminalChat={tabActions.terminalChats.has(session.id)}
        submissionActions={terminalSubmissionActions}
        terminal={terminal}
        keymap={keymap}
        onRestart={() => void restartSession(session)}
        onFit={rememberFitSize}
        modelAnchor={group === "main" ? mainModelAnchor : companionModelAnchor}
        reasoningAnchor={group === "main" ? mainReasoningAnchor : companionReasoningAnchor}
        onChangeModel={() => openModelPicker(session)}
        onChangeReasoning={() => openReasoningPicker(session)}
        reveal={revealForTask?.sessionId === session.id ? revealForTask : undefined}
        onForkMessage={(item) => {
          if (chat !== undefined) void forkMessage(session, chat, item);
        }}
        onRewindMessage={(item) => void requestRewind(session, item)}
      />
    );
  };

  const terminalPane = (terminal: TerminalInfo, group: TaskTabGroup) => (
    <TerminalView
      key={terminal.id}
      client={client}
      terminal={terminal}
      onFit={rememberFitSize}
      autoFocus={autoFocusIn(group)}
    />
  );

  const paneContent = (group: TaskTabGroup) => {
    const selected = group === "main" ? mainTab : companionTab;
    const session = group === "main" ? mainSession : companionSession;
    const terminal = group === "main" ? mainTerminal : companionTerminal;
    if (selected === undefined && group === "main" && !companionHasTabs) {
      return (
        <div className="visual-main-empty visual-workspace-empty">{addSessionControl("main")}</div>
      );
    }
    if (selected?.kind === "terminal") {
      return terminal === undefined ? null : terminalPane(terminal, group);
    }
    return session === undefined ? null : sessionSurface(session, group);
  };

  const dialogs = (
    <TaskDialogs
      client={client}
      taskOpen={task !== undefined}
      dialog={dialog}
      setDialog={setDialog}
      setFailure={setFailure}
      report={report}
      sessionById={sessionById}
      chatFor={chatFor}
      drivers={drivers}
      profiles={profiles}
      config={config}
      capabilitiesReady={capabilitiesReady}
      capabilitiesFailed={capabilitiesFailed}
      retryCapabilities={retryCapabilities}
      stagedSwitches={stagedSwitches}
      setStagedSwitch={setStagedSwitch}
      companionSessionId={companionSession?.id}
      onRetriedFirstTurn={focusSessionPane}
      onRewindConfirmed={confirmRewind}
      anchors={{
        mainModel: mainModelAnchor,
        mainReasoning: mainReasoningAnchor,
        companionModel: companionModelAnchor,
        companionReasoning: companionReasoningAnchor,
      }}
      layout={layout}
      focusGroup={focusGroup}
    />
  );

  return {
    draftStorageFailed: chatDrafts.storageFailed,
    notice:
      failure === undefined ? null : (
        <div className="visual-workspace-alert flex flex-wrap items-center gap-2" role="alert">
          <span>{failure}</span>
        </div>
      ),
    main:
      layout === undefined ? null : (
        <VisualWorkspaceGroups
          main={
            <TaskGroupPane
              id={MAIN_PANE_ID}
              labelledBy={mainTab === undefined ? undefined : `tab-${tabId(mainTab)}`}
              top={position === "top" ? strip("main") : undefined}
              bottom={position === "bottom" ? strip("main") : undefined}
            >
              {paneContent("main")}
            </TaskGroupPane>
          }
          companion={
            <TaskGroupPane
              id={COMPANION_PANE_ID}
              labelledBy={companionTab === undefined ? undefined : `tab-${tabId(companionTab)}`}
              top={position === "top" ? strip("companion") : undefined}
              bottom={position === "bottom" ? strip("companion") : undefined}
            >
              {paneContent("companion")}
            </TaskGroupPane>
          }
          mainVisible={mainVisible}
          companionVisible={companionVisible}
          expanded={layout.expanded}
          width={companionWidth}
          min={companionLimits.min}
          max={companionLimits.max}
          onResize={resizeCompanion}
          onFocusGroup={setFocusGroup}
          onDrop={tabActions.dropTab}
        />
      ),
    dialogs,
    prefix,
    prefixEnabled: active && dialog === undefined,
    actionAvailability,
  };
}
