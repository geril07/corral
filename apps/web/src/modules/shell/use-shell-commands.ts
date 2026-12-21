import { createDirectKeymap, createPrefixKeymap } from "@corral/client/prefix-keymap";
import { stepActive } from "@corral/client/terminal-selection";
import {
  ACTION_IDS,
  DEFAULT_PREFIX,
  DIRECT_ACTION_IDS,
  isActionId,
  type ActionId,
  type DirectActionId,
} from "@corral/client/resolve-keymap";
import { useCallback, useMemo, useRef, useState } from "react";
import { moveAreaFocus } from "../../common/focus/index.ts";
import { toast } from "../../common/ui/index.ts";
import {
  ACTION_GROUP_OF,
  ACTION_LABELS,
  actionAvailability,
  modifierPlatform,
  usePausedPalette,
  usePrefixMode,
  type ActionAvailability,
  type ActionEntry,
  type ActionTable,
} from "../keymap/index.ts";
import type { VisualShellViewProps } from "./shell-types.ts";
import { type ShellNavigation } from "./use-shell-navigation.ts";

export function useShellCommands(
  {
    shortcut,
    onSelectTask: selectTask,
    onAddProject,
    onNewTask,
    onImportSession,
    onFindTask,
    onOpenSettings,
    newTaskShortcut,
    importSessionShortcut,
    findTaskShortcut,
    settingsShortcut,
    addProjectShortcut,
    focusSidebarShortcut,
    nextAreaShortcut,
    previousAreaShortcut,
    settleShortcut,
    paletteShortcut,
    paletteKeysEnabled = false,
    taskActionAvailability,
    direct,
    prefixExtra,
    prefixEnabled = true,
    taskActions,
    renameShortcut,
    removeShortcut,
  }: VisualShellViewProps,
  {
    selected,
    focusList,
    taskOrder,
    toggleSidebar,
    toggleSettle,
    sidebar: { currentTaskId },
  }: ShellNavigation,
) {
  const paletteOpener = useRef<HTMLElement | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const prefix =
    shortcut?.prefix ??
    newTaskShortcut?.prefix ??
    importSessionShortcut?.prefix ??
    findTaskShortcut?.prefix ??
    settingsShortcut?.prefix ??
    renameShortcut?.prefix ??
    removeShortcut?.prefix ??
    paletteShortcut?.prefix ??
    DEFAULT_PREFIX;
  const keymap = useMemo(() => {
    const bindings: Record<string, string> = {};
    if (shortcut?.binding !== null && shortcut?.binding !== undefined)
      bindings[shortcut.binding] = "toggle-sidebar";
    if (newTaskShortcut?.binding !== null && newTaskShortcut?.binding !== undefined)
      bindings[newTaskShortcut.binding] = "new-task";
    if (
      onImportSession !== undefined &&
      importSessionShortcut?.binding !== null &&
      importSessionShortcut?.binding !== undefined
    )
      bindings[importSessionShortcut.binding] = "import-session";
    if (
      onFindTask !== undefined &&
      findTaskShortcut?.binding !== null &&
      findTaskShortcut?.binding !== undefined
    )
      bindings[findTaskShortcut.binding] = "find-task";
    if (settingsShortcut?.binding !== null && settingsShortcut?.binding !== undefined)
      bindings[settingsShortcut.binding] = "settings";
    if (focusSidebarShortcut?.binding !== null && focusSidebarShortcut?.binding !== undefined)
      bindings[focusSidebarShortcut.binding] = "focus-sidebar";
    if (nextAreaShortcut?.binding !== null && nextAreaShortcut?.binding !== undefined)
      bindings[nextAreaShortcut.binding] = "focus-next-area";
    if (previousAreaShortcut?.binding !== null && previousAreaShortcut?.binding !== undefined)
      bindings[previousAreaShortcut.binding] = "focus-previous-area";
    if (taskActions !== undefined) {
      if (renameShortcut?.binding !== null && renameShortcut?.binding !== undefined)
        bindings[renameShortcut.binding] = "rename-task";
      if (removeShortcut?.binding !== null && removeShortcut?.binding !== undefined)
        bindings[removeShortcut.binding] = "remove-task";
    }
    if (taskActions?.onToggleSettle !== undefined) {
      if (settleShortcut?.binding !== null && settleShortcut?.binding !== undefined)
        bindings[settleShortcut.binding] = "settle-task";
    }
    if (addProjectShortcut?.binding !== null && addProjectShortcut?.binding !== undefined)
      bindings[addProjectShortcut.binding] = "add-project";
    if (paletteShortcut?.binding !== null && paletteShortcut?.binding !== undefined)
      bindings[paletteShortcut.binding] = "command-palette";
    if (prefixExtra !== undefined) {
      for (const [chord, action] of Object.entries(prefixExtra.bindings)) {
        bindings[chord] = action;
      }
    }
    return createPrefixKeymap(prefix, bindings);
  }, [
    addProjectShortcut,
    findTaskShortcut,
    focusSidebarShortcut,
    newTaskShortcut,
    nextAreaShortcut,
    importSessionShortcut,
    onFindTask,
    onImportSession,
    paletteShortcut,
    prefix,
    prefixExtra,
    previousAreaShortcut,
    removeShortcut,
    renameShortcut,
    settingsShortcut,
    settleShortcut,
    shortcut,
    taskActions,
  ]);
  const directKeymap = useMemo(() => {
    if (direct === undefined) return undefined;
    const bindings: Record<string, DirectActionId> = {};
    for (const action of DIRECT_ACTION_IDS) {
      const chord = direct.bindings[action];
      if (chord !== null) bindings[chord] = action;
    }
    return createDirectKeymap<DirectActionId>(bindings, modifierPlatform());
  }, [direct]);
  const openPalette = useCallback(() => {
    // The palette closes back to what had the keyboard when its chord ran. The element is read
    // at invocation, not at mount: the chord can arrive from the terminal or from Settings.
    const active = document.activeElement;
    paletteOpener.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    setPaletteOpen(true);
  }, []);
  /** The one dispatch: chords, palette rows and mirrored controls all reach their action here. */
  const dispatch = useCallback(
    (action: string) => {
      if (action === "toggle-sidebar") toggleSidebar();
      else if (action === "new-task") onNewTask?.();
      else if (action === "import-session") onImportSession?.();
      else if (action === "find-task") onFindTask?.();
      else if (action === "settings") onOpenSettings?.();
      else if (action === "add-project") onAddProject?.();
      else if (action === "focus-sidebar") focusList();
      else if (action === "focus-next-area") moveAreaFocus(1);
      else if (action === "focus-previous-area") moveAreaFocus(-1);
      else if (action === "command-palette") openPalette();
      else if (action === "next-task" || action === "previous-task") {
        const next = stepActive(taskOrder, selected?.id, action === "next-task" ? 1 : -1);
        if (next !== undefined) selectTask(next);
      } else if (action === "rename-task" || action === "remove-task" || action === "settle-task") {
        if (currentTaskId === undefined) return;
        if (action === "rename-task") taskActions?.onRename(currentTaskId);
        else if (action === "remove-task") taskActions?.onRemove(currentTaskId);
        else toggleSettle(currentTaskId);
      } else prefixExtra?.onAction(action);
    },
    [
      currentTaskId,
      focusList,
      onAddProject,
      onFindTask,
      onImportSession,
      onNewTask,
      onOpenSettings,
      openPalette,
      prefixExtra,
      selected?.id,
      selectTask,
      taskActions,
      taskOrder,
      toggleSidebar,
      toggleSettle,
    ],
  );
  const actions = useMemo<ActionTable>(() => {
    const availabilityFor = (action: ActionId): ActionAvailability => {
      // A session action needs a task on screen; the working area says the same for every one.
      if (ACTION_GROUP_OF[action] === "Sessions" && currentTaskId === undefined)
        return actionAvailability(false, "Select a task first.");
      switch (action) {
        case "toggle-sidebar":
        case "focus-sidebar":
        case "focus-next-area":
        case "focus-previous-area":
        case "command-palette":
        case "find-task":
          return { enabled: true };
        case "new-task":
          return actionAvailability(onNewTask !== undefined, "Creating tasks is unavailable here.");
        case "import-session":
          return actionAvailability(
            onImportSession !== undefined,
            "Importing sessions is unavailable here.",
          );
        case "settings":
          return actionAvailability(onOpenSettings !== undefined, "Settings is unavailable here.");
        case "add-project":
          return actionAvailability(
            onAddProject !== undefined,
            "Adding projects is unavailable here.",
          );
        case "rename-task":
          return actionAvailability(currentTaskId !== undefined, "Select a task to rename.");
        case "remove-task":
          return actionAvailability(currentTaskId !== undefined, "Select a task to remove.");
        case "settle-task":
          return actionAvailability(currentTaskId !== undefined, "Select a task to settle.");
        case "find-file":
          return (
            taskActionAvailability?.["find-file"] ??
            actionAvailability(false, "Select a task first.")
          );
        case "open-changes":
          return (
            taskActionAvailability?.["open-changes"] ??
            actionAvailability(false, "Select a task first.")
          );
        case "open-files":
          return (
            taskActionAvailability?.["open-files"] ??
            actionAvailability(false, "Select a task first.")
          );
        case "next-task": {
          const next = stepActive(taskOrder, selected?.id, 1);
          return actionAvailability(
            next !== undefined && next !== selected?.id,
            "There is no next task.",
          );
        }
        case "previous-task": {
          const previous = stepActive(taskOrder, selected?.id, -1);
          return actionAvailability(
            previous !== undefined && previous !== selected?.id,
            "There is no previous task.",
          );
        }
        default:
          return taskActionAvailability?.[action] ?? { enabled: true };
      }
    };
    const entryFor = (action: ActionId): ActionEntry => {
      const availability = availabilityFor(action);
      return availability.enabled
        ? {
            label: ACTION_LABELS[action],
            group: ACTION_GROUP_OF[action],
            enabled: true,
            run: () => dispatch(action),
          }
        : {
            label: ACTION_LABELS[action],
            group: ACTION_GROUP_OF[action],
            enabled: false,
            reason: availability.reason,
            ...(availability.retry === undefined ? {} : { retry: availability.retry }),
            run: () => dispatch(action),
          };
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one entry per ActionId option
    const table = Object.fromEntries(
      ACTION_IDS.map((action): [ActionId, ActionEntry] => [action, entryFor(action)]),
    ) as ActionTable;
    return table;
  }, [
    currentTaskId,
    dispatch,
    onAddProject,
    onImportSession,
    onNewTask,
    onOpenSettings,
    selected?.id,
    taskActionAvailability,
    taskOrder,
  ]);
  /** A chord on an unavailable action says why instead of running it. */
  const runAction = useCallback(
    (action: string) => {
      const entry = isActionId(action) ? actions[action] : undefined;
      if (entry === undefined) {
        dispatch(action);
        return;
      }
      if (!entry.enabled) {
        // A refusal with a local recovery keeps its shortcut: the action's own surface shows the
        // sentence and its Retry.
        if (entry.retry !== undefined) entry.run();
        else toast.add({ title: entry.reason });
        return;
      }
      entry.run();
    },
    [actions, dispatch],
  );
  const armed = usePrefixMode(
    keymap,
    runAction,
    prefixEnabled && !paletteOpen,
    directKeymap === undefined || direct === undefined
      ? undefined
      : { keymap: directKeymap, onAction: direct.onAction },
  );
  usePausedPalette(
    paletteShortcut?.prefix ?? prefix,
    paletteShortcut?.binding ?? null,
    openPalette,
    paletteKeysEnabled && !paletteOpen,
  );

  return {
    armed,
    prefix,
    actions,
    paletteOpen,
    paletteOpener,
    closePalette: (action?: string) => {
      setPaletteOpen(false);
      if (action !== undefined) runAction(action);
    },
  };
}
