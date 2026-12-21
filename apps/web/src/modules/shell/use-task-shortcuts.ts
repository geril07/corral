import type { ActionId, ResolvedKeymap } from "@corral/client/resolve-keymap";
import type { ChatTurnState } from "@corral/protocol/chat";
import type { Session, TerminalInfo } from "@corral/protocol/rpc";
import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ChatSessionHandle } from "../chat/index.ts";
import {
  actionAvailability as availabilityOf,
  bindingOf,
  type ActionAvailability,
} from "../keymap/index.ts";
import {
  tabAt,
  stepTab,
  tabsInGroup,
  type TaskTab,
  type TaskTabGroup,
  type TaskTabLayout,
} from "./task-tabs.ts";

const ACTIONS: readonly ActionId[] = [
  "new-terminal",
  "close-tab",
  "toggle-companion",
  "move-tab",
  "focus-companion",
  "next-session",
  "previous-session",
  "restart-session",
  "reload-session",
  "abort-turn",
  "change-model",
  "change-reasoning",
  "rename-session",
  "find-file",
  "open-changes",
  "open-files",
  "session-1",
  "session-2",
  "session-3",
  "session-4",
  "session-5",
  "session-6",
  "session-7",
  "session-8",
  "session-9",
];

/** The task actions a chord reaches; each one already knows the session it targets. */
export interface TaskShortcutHandlers {
  newTerminal: () => void;
  closeTab: () => void;
  toggleCompanion: () => void;
  moveTab: () => void;
  focusCompanion: () => void;
  stepSession: (direction: 1 | -1) => void;
  restartSession: () => void;
  reloadSession: () => void;
  abortTurn: () => void;
  changeModel: () => void;
  changeReasoning: () => void;
  renameSession: () => void;
  selectSessionNumber: (number: number) => void;
  findFile: () => void;
  openChanges: () => void;
  openFiles: () => void;
}

/** What the chords, the palette and a refused chord report about this task's actions. */
export interface TaskShortcuts {
  prefix: { bindings: Readonly<Record<string, string>>; onAction: (action: string) => void };
  actionAvailability: Partial<Record<ActionId, ActionAvailability>>;
}

/**
 * Wires the keymap to the working area: which chord runs which action, and what a refused chord
 * can say about the reason. The handlers stay with the hook that owns their state.
 */
export function useTaskShortcuts({
  keymap,
  hasTask,
  layout,
  focusGroup,
  focusedSession,
  focusedTerminal,
  focusedChat,
  focusedTurn,
  focusedTab,
  handlers,
}: {
  keymap: ResolvedKeymap;
  hasTask: boolean;
  layout: TaskTabLayout | undefined;
  focusGroup: TaskTabGroup;
  focusedSession: Session | undefined;
  focusedTerminal: TerminalInfo | undefined;
  focusedChat: ChatSessionHandle | undefined;
  focusedTurn: ChatTurnState;
  focusedTab: TaskTab | undefined;
  handlers: TaskShortcutHandlers;
}): TaskShortcuts {
  const runAction = useCallback(
    (action: string) => {
      if (action === "new-terminal") handlers.newTerminal();
      else if (action === "close-tab") handlers.closeTab();
      else if (action === "toggle-companion") handlers.toggleCompanion();
      else if (action === "move-tab") handlers.moveTab();
      else if (action === "focus-companion") handlers.focusCompanion();
      else if (action === "next-session") handlers.stepSession(1);
      else if (action === "previous-session") handlers.stepSession(-1);
      else if (action === "restart-session") handlers.restartSession();
      else if (action === "reload-session") handlers.reloadSession();
      else if (action === "abort-turn") handlers.abortTurn();
      else if (action === "change-model") handlers.changeModel();
      else if (action === "change-reasoning") handlers.changeReasoning();
      else if (action === "rename-session") handlers.renameSession();
      else if (action === "find-file") handlers.findFile();
      else if (action === "open-changes") handlers.openChanges();
      else if (action === "open-files") handlers.openFiles();
      else if (action.startsWith("session-")) {
        const number = Number(action.slice("session-".length));
        if (Number.isInteger(number)) handlers.selectSessionNumber(number);
      }
    },
    [handlers],
  );

  const runActionRef = useRef(runAction);
  useLayoutEffect(() => {
    runActionRef.current = runAction;
  }, [runAction]);
  const stableOnAction = useCallback((action: string) => runActionRef.current(action), []);

  const bindings = useMemo(() => {
    const result: Record<string, string> = {};
    for (const action of ACTIONS) {
      const chord = bindingOf(keymap, action);
      if (typeof chord === "string") result[chord] = action;
    }
    return result;
  }, [keymap]);

  const prefix = useMemo(
    () =>
      hasTask ? { bindings, onAction: stableOnAction } : { bindings: {}, onAction: stableOnAction },
    [bindings, hasTask, stableOnAction],
  );

  const focusedTabCount = layout === undefined ? 0 : tabsInGroup(layout, focusGroup).length;
  // `focus-companion` moves to the other group; with no tabs there, its chord would be silent.
  const otherGroupTabs =
    layout === undefined
      ? 0
      : tabsInGroup(layout, focusGroup === "main" ? "companion" : "main").length;
  const goToSession = (number: number): ActionAvailability => {
    if (layout !== undefined && tabAt(layout, focusGroup, number) !== undefined)
      return { enabled: true };
    return focusedTabCount === 0
      ? availabilityOf(false, "This task has no tabs.")
      : availabilityOf(
          false,
          `This task has only ${focusedTabCount} tab${focusedTabCount === 1 ? "" : "s"}.`,
        );
  };
  const actionAvailability: Partial<Record<ActionId, ActionAvailability>> = {
    "new-terminal": availabilityOf(hasTask, "Select a task first."),
    "restart-session":
      focusedSession === undefined
        ? availabilityOf(false, "Select a session to restart.")
        : focusedSession.pendingFirstTurn != null
          ? availabilityOf(false, "Retry the failed first message first.")
          : availabilityOf(focusedSession.state !== "running", "This session is running."),
    "reload-session":
      focusedSession === undefined
        ? availabilityOf(false, "Select a chat session to reload.")
        : focusedSession.pendingFirstTurn != null
          ? availabilityOf(false, "Retry the failed first message first.")
          : availabilityOf(focusedTurn !== "working", "The turn is still working."),
    "rename-session": availabilityOf(
      focusedSession !== undefined || focusedTerminal !== undefined,
      "Select a session to rename.",
    ),
    "find-file": availabilityOf(hasTask, "Select a task first."),
    "open-changes": availabilityOf(hasTask, "Select a task first."),
    "open-files": availabilityOf(hasTask, "Select a task first."),
    "next-session": availabilityOf(
      layout !== undefined && stepTab(layout, focusGroup, 1) !== undefined,
      "This task has fewer than two sessions.",
    ),
    "previous-session": availabilityOf(
      layout !== undefined && stepTab(layout, focusGroup, -1) !== undefined,
      "This task has fewer than two sessions.",
    ),
    "abort-turn":
      focusedChat === undefined
        ? availabilityOf(false, "Only a running chat session has a turn to abort.")
        : focusedChat.aborting
          ? availabilityOf(false, "This turn is stopping.")
          : availabilityOf(focusedTurn === "working", "No turn is working in this chat session."),
    "change-model": availabilityOf(
      focusedChat !== undefined,
      "Only a running chat session has a model control.",
    ),
    "change-reasoning": availabilityOf(
      focusedChat !== undefined,
      "Only a running chat session has a reasoning control.",
    ),
    "close-tab": availabilityOf(focusedTab !== undefined, "Select an agent session."),
    "toggle-companion": { enabled: true },
    "move-tab": availabilityOf(focusedTab !== undefined, "Select an agent session."),
    "focus-companion": availabilityOf(otherGroupTabs > 0, "The other group has no tabs."),
    "session-1": goToSession(1),
    "session-2": goToSession(2),
    "session-3": goToSession(3),
    "session-4": goToSession(4),
    "session-5": goToSession(5),
    "session-6": goToSession(6),
    "session-7": goToSession(7),
    "session-8": goToSession(8),
    "session-9": goToSession(9),
  };

  return { prefix, actionAvailability };
}
