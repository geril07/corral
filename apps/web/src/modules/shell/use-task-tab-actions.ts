import type { CorralClient } from "@corral/client/corral-client";
import type { Task, TerminalInfo, TerminalSize } from "@corral/protocol/rpc";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { VisualTabDrop } from "../../common/ui/index.ts";
import {
  activeTab,
  addTab,
  closeTab,
  focusGroup as focusLayoutGroup,
  moveTab,
  selectTab,
  tabAt,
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
  terminals: readonly TerminalInfo[];
  terminalsLoaded: boolean;
  pendingTerminals: RefObject<Set<string>>;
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
}

/**
 * The task working area's tab actions and focus handoff when a terminal closes or exits.
 * The pane components only render what this keeps.
 */
export function useTaskTabActions(options: TaskTabActionsOptions): TaskTabActions {
  const {
    client,
    task,
    terminals,
    terminalsLoaded,
    pendingTerminals,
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

  const markPendingTerminal = useCallback(
    (terminalId: string) => {
      pendingTerminals.current.add(terminalId);
    },
    [pendingTerminals],
  );

  const startShell = useCallback(
    async (group: TaskTabGroup = focusGroup) => {
      if (task === undefined) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      setFailure(undefined);
      try {
        const terminal = await client.connection.api.terminals.create({
          taskId: owner.id,
          size: fitSize.current,
        });
        markPendingTerminal(terminal.id);
        changeFor(owner, (current) =>
          addTab(current, { kind: "terminal", terminalId: terminal.id, group }),
        );
        if (taskIdRef.current === owner.id) focusPane(group, `terminal:${terminal.id}`);
      } catch (error) {
        if (taskIdRef.current === owner.id) report(error);
      }
    },
    [
      changeFor,
      client,
      fitSize,
      focusGroup,
      focusPane,
      markPendingTerminal,
      report,
      setFailure,
      task,
      taskIdRef,
    ],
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

  // Once `terminals.watch` lists a newly created terminal, drop it from the pending grace set.
  useEffect(() => {
    if (!terminalsLoaded) return;
    const present = new Set(terminals.map((terminal) => terminal.id));
    for (const terminalId of pendingTerminals.current) {
      if (present.has(terminalId)) pendingTerminals.current.delete(terminalId);
    }
  }, [pendingTerminals, terminals, terminalsLoaded]);

  // When a focused terminal exits on its own (e.g. `exit` or `Ctrl+D`), the server removes it and
  // `reconcileLayout` selects the fallback tab; hand focus to that fallback pane so the keyboard
  // never lands on `document.body`.
  const previousActiveRef = useRef<{ taskId: string; id: string; group: TaskTabGroup } | undefined>(
    undefined,
  );
  useEffect(() => {
    const current = layout === undefined ? undefined : activeTab(layout, focusGroup);
    const previous = previousActiveRef.current;
    previousActiveRef.current =
      task === undefined || current === undefined
        ? undefined
        : { taskId: task.id, id: tabId(current), group: focusGroup };
    if (
      task === undefined ||
      layout === undefined ||
      previous === undefined ||
      previous.taskId !== task.id ||
      !previous.id.startsWith("terminal:")
    )
      return;
    const stillExists = layout.tabs.some((tab) => tabId(tab) === previous.id);
    if (stillExists) return;
    const fallback = activeTab(layout, layout.focused);
    if (fallback !== undefined) focusPane(layout.focused, tabId(fallback));
    else focusAddSession(layout.focused);
  }, [focusAddSession, focusGroup, focusPane, layout, task]);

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
      const tab = tabAt(layout, focusGroup, number);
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
  };
}
