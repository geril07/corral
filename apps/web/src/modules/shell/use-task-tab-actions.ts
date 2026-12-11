import type { CorralClient } from "@corral/client/corral-client";
import type { Session, Task, TerminalInfo, TerminalSize } from "@corral/protocol/rpc";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { VisualTabDrop } from "../../common/ui/index.ts";
import {
  activeTab,
  addTab,
  closeTab,
  focusGroup as focusLayoutGroup,
  moveTab,
  selectTab,
  sessionTabAt,
  stepTab,
  tabId,
  tabsInGroup,
  toggleExpanded,
  type TaskTabGroup,
  type TaskTabLayout,
} from "./task-tabs.ts";

export interface TaskTabActionsOptions {
  client: CorralClient;
  task: Task | undefined;
  sessions: readonly Session[];
  ofTask: readonly Session[];
  terminals: readonly TerminalInfo[];
  terminalsLoaded: boolean;
  layout: TaskTabLayout | undefined;
  change: (update: (current: TaskTabLayout) => TaskTabLayout) => void;
  changeFor: (
    owner: Pick<Task, "id" | "primarySessionId">,
    update: (current: TaskTabLayout) => TaskTabLayout,
  ) => void;
  focusGroup: TaskTabGroup;
  setFocusGroup: (group: TaskTabGroup) => void;
  focusPane: (group: TaskTabGroup, tab?: string) => void;
  focusTab: (id: string, group: TaskTabGroup) => void;
  focusAddSession: (group: TaskTabGroup) => void;
  /** The task on screen when an action started; async replies must not land on another task. */
  taskIdRef: RefObject<string | undefined>;
  setFailure: (message: string | undefined) => void;
  report: (error: unknown) => void;
  fitSize: RefObject<TerminalSize>;
}

export interface TaskTabActions {
  startShell: (group?: TaskTabGroup) => Promise<void>;
  close: (id: string) => Promise<void>;
  closeFocused: () => void;
  select: (id: string) => void;
  moveTo: (id: string, group: TaskTabGroup, index?: number) => void;
  move: () => void;
  dropTab: (drop: VisualTabDrop) => void;
  step: (direction: 1 | -1) => void;
  selectNumber: (number: number) => void;
  toggleGroup: (group?: TaskTabGroup) => void;
  focusCompanion: () => void;
  /** A terminal whose tab was just added: the watch may not list it for a frame. */
  markPendingTerminal: (terminalId: string) => void;
  /** Open a tab as chat instead of its terminal; a presentation choice, not the session record. */
  terminalChats: ReadonlySet<string>;
  toggleTerminalChat: (session: Session) => void;
}

interface PendingSessionTab {
  sessionId: string;
  owner: Pick<Task, "id" | "primarySessionId">;
  group: TaskTabGroup;
}

/**
 * The task working area's tab actions and the effects that reconcile its device-local layout with
 * the server's session and terminal lists. The pane components only render what this keeps.
 */
export function useTaskTabActions(options: TaskTabActionsOptions): TaskTabActions {
  const {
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
  } = options;

  const [pendingTabs, setPendingTabs] = useState<readonly PendingSessionTab[]>([]);
  // A terminal id whose tab was just added: the watch may not list it for a frame, and cleanup
  // must not treat that gap as "closed elsewhere".
  const pendingTerminals = useRef(new Set<string>());
  const [terminalChats, setTerminalChats] = useState<ReadonlySet<string>>(() => new Set());

  // The RPC reply and sessions.watch are independent: reconcile only after the watch knows the
  // new session, or it can discard the requested group before that session is visible.
  useEffect(() => {
    const ready = pendingTabs.filter(({ sessionId }) =>
      sessions.some((session) => session.id === sessionId),
    );
    if (ready.length === 0) return;
    setPendingTabs((previous) => previous.filter((entry) => !ready.includes(entry)));
    for (const { sessionId, owner, group } of ready) {
      changeFor(owner, (current) => addTab(current, { kind: "session", sessionId, group }));
      if (taskIdRef.current === owner.id) focusPane(group, `session:${sessionId}`);
    }
  }, [changeFor, focusPane, pendingTabs, sessions]);

  const startShell = useCallback(
    async (group: TaskTabGroup = focusGroup) => {
      if (task === undefined) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      setFailure(undefined);
      try {
        const { id: sessionId } = await client.connection.api.sessions.start({
          taskId: owner.id,
          kind: "shell",
          size: fitSize.current,
        });
        setPendingTabs((previous) => [...previous, { sessionId, owner, group }]);
      } catch (error) {
        if (taskIdRef.current === owner.id) report(error);
      }
    },
    [client, fitSize, focusGroup, report, setFailure, task, taskIdRef],
  );

  /**
   * Closing any tab except the primary ends its session first — a shell's process
   * group or a chat driver stops, a running turn is aborted — and only then removes the view. The
   * owning task is captured before the stop, so switching tasks during the abort grace still
   * closes that task's tab and leaves the task now on screen alone.
   */
  const close = useCallback(
    async (id: string) => {
      if (layout === undefined || task === undefined) return;
      const tab = layout.tabs.find((candidate) => tabId(candidate) === id);
      if (tab === undefined) return;
      if (tab.kind === "session" && tab.sessionId === task.primarySessionId) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      const stillOnOwner = () => taskIdRef.current === owner.id;
      if (stillOnOwner()) setFailure(undefined);
      if (tab.kind === "session" && tab.sessionId !== undefined) {
        try {
          await client.connection.api.sessions.stop({ id: tab.sessionId });
        } catch (error) {
          if (stillOnOwner()) report(error);
          return;
        }
      }
      // A loose terminal is killed only while the server still lists it; one the watch has already
      // dropped leaves nothing to close, and the tab just goes.
      if (
        tab.kind === "terminal" &&
        tab.terminalId !== undefined &&
        terminals.some((candidate) => candidate.id === tab.terminalId)
      ) {
        try {
          await client.connection.api.terminals.close({ id: tab.terminalId });
        } catch (error) {
          if (stillOnOwner()) report(error);
          return;
        }
      }
      const after = closeTab(layout, id, owner.primarySessionId);
      if (after === layout) return;
      changeFor(owner, (current) => closeTab(current, id, owner.primarySessionId));
      // The owning task is closed either way; only the task on screen owns the keyboard and the
      // selection that the removal changes underneath it.
      if (!stillOnOwner()) return;
      const remaining = activeTab(after, tab.group);
      if (remaining !== undefined) {
        setFocusGroup(tab.group);
        focusPane(tab.group, tabId(remaining));
        return;
      }
      setFocusGroup(after.focused);
      const remainingGroup = activeTab(after, after.focused);
      if (remainingGroup !== undefined) focusPane(after.focused, tabId(remainingGroup));
      else focusAddSession(after.focused);
    },
    [
      changeFor,
      client,
      focusAddSession,
      focusPane,
      layout,
      report,
      setFailure,
      setFocusGroup,
      task,
      taskIdRef,
      terminals,
    ],
  );

  const closeFocused = useCallback(() => {
    if (layout === undefined || task === undefined) return;
    const tab = activeTab(layout, focusGroup);
    if (tab === undefined) return;
    if (tab.kind === "session" && tab.sessionId === task.primarySessionId) {
      setFailure("The primary session is not a closable view.");
      return;
    }
    void close(tabId(tab));
  }, [close, focusGroup, layout, setFailure, task]);

  // A shell whose process is gone is over: close its tab instead of leaving a stopped pane and a
  // restart notice. A failed launch keeps its tab, because that pane carries the reason the shell
  // never started. Agents keep their tab — it is the conversation and the way back into it.
  const closingExited = useRef(new Set<string>());
  useEffect(() => {
    if (task === undefined) return;
    for (const session of ofTask) {
      if (session.kind !== "shell" || session.id === task.primarySessionId) continue;
      if (closingExited.current.has(session.id)) continue;
      const terminal = terminals.find((candidate) => candidate.id === session.terminalId);
      const over =
        session.launchError == null && (session.state !== "running" || terminal?.exit != null);
      if (!over) continue;
      const tab = layout?.tabs.find(
        (candidate) => candidate.kind === "session" && candidate.sessionId === session.id,
      );
      if (tab === undefined) continue;
      closingExited.current.add(session.id);
      void close(tabId(tab));
    }
  }, [close, layout, ofTask, task, terminals]);

  // A loose terminal lives in the server's memory, not in the layout: once the watch no longer
  // lists one, its tab has nothing to show. A terminal this view just created is exempt for the
  // frame between `files.openEditor`'s reply and the watch that lists it.
  useEffect(() => {
    if (task === undefined || layout === undefined || !terminalsLoaded) return;
    const present = new Set(terminals.map((terminal) => terminal.id));
    for (const terminalId of pendingTerminals.current) {
      if (present.has(terminalId)) pendingTerminals.current.delete(terminalId);
    }
    const stale = layout.tabs.filter(
      (tab) =>
        tab.kind === "terminal" &&
        tab.terminalId !== undefined &&
        !present.has(tab.terminalId) &&
        !pendingTerminals.current.has(tab.terminalId),
    );
    if (stale.length === 0) return;
    const owner = { id: task.id, primarySessionId: task.primarySessionId };
    changeFor(owner, (current) =>
      stale.reduce((next, tab) => closeTab(next, tabId(tab), owner.primarySessionId), current),
    );
  }, [changeFor, layout, task, terminals, terminalsLoaded]);

  const select = useCallback(
    (id: string) => {
      if (layout === undefined) return;
      const tab = layout.tabs.find((candidate) => tabId(candidate) === id);
      if (tab === undefined) return;
      setFailure(undefined);
      change((current) => selectTab(current, id));
      setFocusGroup(tab.group);
      focusPane(tab.group, id);
    },
    [change, focusPane, layout, setFailure, setFocusGroup],
  );

  const moveTo = useCallback(
    (id: string, group: TaskTabGroup, index?: number) => {
      if (layout === undefined) return;
      const after = moveTab(layout, id, group, index);
      if (after === layout) return;
      setFailure(undefined);
      change((current) => moveTab(current, id, group, index));
      focusTab(id, group);
    },
    [change, focusTab, layout, setFailure],
  );

  const move = useCallback(() => {
    if (layout === undefined) return;
    const tab = activeTab(layout, focusGroup);
    if (tab === undefined) return;
    moveTo(tabId(tab), tab.group === "main" ? "companion" : "main");
  }, [focusGroup, layout, moveTo]);

  const dropTab = useCallback(
    (drop: VisualTabDrop) => {
      if (layout === undefined || drop.id === drop.over) return;
      const items = tabsInGroup(layout, drop.group).filter((tab) => tabId(tab) !== drop.id);
      const over = items.findIndex((tab) => tabId(tab) === drop.over);
      const index = over < 0 ? items.length : over + (drop.after ? 1 : 0);
      moveTo(drop.id, drop.group, index);
    },
    [layout, moveTo],
  );

  const step = useCallback(
    (direction: 1 | -1) => {
      if (layout === undefined) return;
      const tab = stepTab(layout, focusGroup, direction);
      if (tab === undefined) return;
      select(tabId(tab));
    },
    [focusGroup, layout, select],
  );

  const selectNumber = useCallback(
    (number: number) => {
      if (layout === undefined) return;
      const tab = sessionTabAt(layout, focusGroup, number);
      if (tab !== undefined) select(tabId(tab));
    },
    [focusGroup, layout, select],
  );

  const toggleGroup = useCallback(
    (group: TaskTabGroup = focusGroup) => {
      if (layout === undefined) return;
      const next = toggleExpanded(layout, group);
      if (next === layout) return;
      change((current) => toggleExpanded(current, group));
      const selected = activeTab(layout, group);
      focusPane(group, selected === undefined ? undefined : tabId(selected));
    },
    [change, focusGroup, focusPane, layout],
  );

  const focusCompanion = useCallback(() => {
    if (layout === undefined) return;
    const other = focusGroup === "companion" ? "main" : "companion";
    const tab = activeTab(layout, other) ?? tabsInGroup(layout, other)[0];
    if (tab === undefined) return;
    change((current) => focusLayoutGroup(current, other));
    focusPane(other, tabId(tab));
  }, [change, focusGroup, focusPane, layout]);

  const toggleTerminalChat = useCallback((session: Session) => {
    setTerminalChats((current) => {
      const next = new Set(current);
      if (next.has(session.id)) next.delete(session.id);
      else next.add(session.id);
      return next;
    });
  }, []);

  const markPendingTerminal = useCallback((terminalId: string) => {
    pendingTerminals.current.add(terminalId);
  }, []);

  return {
    startShell,
    close,
    closeFocused,
    select,
    moveTo,
    move,
    dropTab,
    step,
    selectNumber,
    toggleGroup,
    focusCompanion,
    markPendingTerminal,
    terminalChats,
    toggleTerminalChat,
  };
}
