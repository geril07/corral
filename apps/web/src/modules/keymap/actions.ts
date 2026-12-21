import type { ActionId, ResolvedKeymap } from "@corral/client/resolve-keymap";

export type ActionGroup = "Sessions" | "Tasks" | "Projects" | "Navigation" | "General";

interface ActionEntryFields {
  label: string;
  group: ActionGroup;
  run: () => void;
}

/** A disabled entry always carries the one sentence saying why it cannot run now. */
export type ActionAvailability =
  | { enabled: true; reason?: string; retry?: undefined }
  | {
      enabled: false;
      reason: string;
      /** A local recovery for this action, offered beside it in the palette. */
      retry?: { label: string; run: () => void };
    };

export type ActionEntry = ActionEntryFields & ActionAvailability;

/**
 * An entry's enabled bit with its reason. Spreading this keeps the table honest: `false` cannot be
 * written without the sentence the palette and the refused chord show.
 */
export function actionAvailability(
  enabled: boolean,
  reason: string,
): { enabled: true } | { enabled: false; reason: string } {
  return enabled ? { enabled: true } : { enabled: false, reason };
}

/** Every action the keymap dispatches and the command palette lists, in one table. */
export type ActionTable = Record<ActionId, ActionEntry>;

/** The group order the palette and the settings surface keep. */
export const ACTION_GROUPS: readonly ActionGroup[] = [
  "Sessions",
  "Tasks",
  "Projects",
  "Navigation",
  "General",
];

/** Names that do not depend on the current state; the settings surface lists every action. */
export const ACTION_LABELS: Readonly<Record<ActionId, string>> = {
  "new-terminal": "New terminal",
  "restart-session": "Restart session",
  "reload-session": "Reload agent",
  "rename-session": "Rename session",
  "next-session": "Next session",
  "previous-session": "Previous session",
  "abort-turn": "Abort the working turn",
  "change-model": "Change the chat model",
  "change-reasoning": "Change the reasoning level",
  "close-tab": "Close tab",
  "toggle-companion": "Maximize panel",
  "move-tab": "Move tab to the other group",
  "focus-companion": "Focus the other group",
  "session-1": "Go to session 1",
  "session-2": "Go to session 2",
  "session-3": "Go to session 3",
  "session-4": "Go to session 4",
  "session-5": "Go to session 5",
  "session-6": "Go to session 6",
  "session-7": "Go to session 7",
  "session-8": "Go to session 8",
  "session-9": "Go to session 9",
  "new-task": "New task",
  "import-session": "Import session",
  "remove-task": "Remove task",
  "rename-task": "Rename task",
  "settle-task": "Settle or unsettle task",
  "find-task": "Search tasks and messages",
  "find-file": "Go to file",
  "open-changes": "Open diff",
  "open-files": "Open files",
  "next-task": "Next task",
  "previous-task": "Previous task",
  "toggle-sidebar": "Toggle sidebar",
  "focus-sidebar": "Focus the sidebar list",
  "focus-next-area": "Focus the next area",
  "focus-previous-area": "Focus the previous area",
  "add-project": "Add project",
  "command-palette": "Command palette",
  settings: "Settings",
};

export const ACTION_GROUP_OF: Readonly<Record<ActionId, ActionGroup>> = {
  "new-terminal": "Sessions",
  "restart-session": "Sessions",
  "reload-session": "Sessions",
  "rename-session": "Sessions",
  "next-session": "Sessions",
  "previous-session": "Sessions",
  "abort-turn": "Sessions",
  "change-model": "Sessions",
  "change-reasoning": "Sessions",
  "close-tab": "Sessions",
  "toggle-companion": "Sessions",
  "move-tab": "Sessions",
  "focus-companion": "Sessions",
  "session-1": "Sessions",
  "session-2": "Sessions",
  "session-3": "Sessions",
  "session-4": "Sessions",
  "session-5": "Sessions",
  "session-6": "Sessions",
  "session-7": "Sessions",
  "session-8": "Sessions",
  "session-9": "Sessions",
  "new-task": "Tasks",
  "import-session": "Tasks",
  "remove-task": "Tasks",
  "rename-task": "Tasks",
  "settle-task": "Tasks",
  "find-task": "Tasks",
  "find-file": "Navigation",
  "open-changes": "Navigation",
  "open-files": "Navigation",
  "next-task": "Tasks",
  "previous-task": "Tasks",
  "toggle-sidebar": "Navigation",
  "focus-sidebar": "Navigation",
  "focus-next-area": "Navigation",
  "focus-previous-area": "Navigation",
  "add-project": "Projects",
  "command-palette": "General",
  settings: "General",
};

/** The chord after the prefix, or `null` when the user unbound the action. */
export function bindingOf(keymap: ResolvedKeymap, action: ActionId): string | null {
  return keymap.bindings[action];
}

/** `alt+a c`: the whole key press, in the config's own syntax. Unbound actions name no key. */
export function formatBinding(keymap: ResolvedKeymap, action: ActionId): string {
  const binding = bindingOf(keymap, action);
  return binding === null ? "unbound" : `${keymap.prefix} ${binding}`;
}
