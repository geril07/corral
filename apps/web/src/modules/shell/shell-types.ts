import type { ConnectionState } from "@corral/client/connection-state";
import { type ActionId, type DirectActionId } from "@corral/client/resolve-keymap";
import type { SnoozePreset } from "@corral/protocol/config";
import { type ReactNode, type Ref } from "react";
import {
  type VisualDraftRow,
  type VisualShortcut,
  type VisualTaskRow,
} from "../../common/ui/index.ts";
import { type ActionAvailability } from "../keymap/index.ts";

/**
 * What a snooze write reported. A refusal carries the server's sentence, so the custom dialog can
 * keep it on screen instead of closing onto a notice the user cannot see.
 */
export interface SnoozeOutcome {
  accepted: boolean;
  message?: string | undefined;
}

/** What a row's secondary actions do; every one reaches a real surface in the production host. */
export interface VisualTaskActions {
  onRename: (id: string) => void;
  onRemove: (id: string) => void;
  onViewSource: (id: string) => void;
  /**
   * Settle an active task, or return a settled one to the active list, without changing sessions.
   * Resolves true only when the server changed the state, false when it refused or nothing moved.
   * Absent in a host with no task store, which then offers no settle control at all.
   */
  onToggleSettle?: ((id: string) => Promise<boolean>) | undefined;
  /**
   * Leaves the task off the active list until `snoozedUntil` (epoch ms), sessions untouched.
   * `accepted` is true only when the server wrote it; a refusal carries the sentence to show.
   */
  onSnooze?: ((id: string, snoozedUntil: number) => Promise<SnoozeOutcome>) | undefined;
  /** Ends a snooze now. Resolves true only when the server wrote it. */
  onUnsnooze?: ((id: string) => Promise<boolean>) | undefined;
  /** Opens the custom wake-time dialog for the task. */
  onSnoozeCustom?: ((id: string) => void) | undefined;
  /** Clears a `Woke` notice by recording that the user has looked at the task. */
  onAcknowledgeWoke?: ((id: string) => void) | undefined;
}

/** The list's mounted rows, for a closing dialog that has to name where the keyboard goes. */
export interface VisualRowFocus {
  /** The row's button as mounted now. */
  rowElement: (id: string) => HTMLElement | null;
  /** A draft's sidebar button as mounted now, for focus left behind by a discard. */
  draftElement: (id: string) => HTMLElement | null;
  /**
   * Snoozes the row with the same selection handoff as the row menu, so the custom dialog writes
   * through one path and can keep a refusal on screen.
   */
  snooze: (id: string, snoozedUntil: number) => Promise<SnoozeOutcome>;
  /**
   * What takes the keyboard when the working area empties: its selected tab, else any tab, else
   * the selected row, else New task, else the sidebar toggle. Never `null` while the shell is
   * mounted, so focus never falls to `<body>`.
   */
  fallbackElement: () => HTMLElement | null;
}

export interface VisualShellViewProps {
  rows: readonly VisualTaskRow[];
  /**
   * Unsent New task drafts, in their stored order, above the task list. A blank draft has no row,
   * so the section is absent when nothing has been typed.
   */
  drafts?: readonly VisualDraftRow[] | undefined;
  /** The draft whose composer is open; its row is the list's current one. */
  activeDraftId?: string | undefined;
  onSelectDraft?: ((id: string) => void) | undefined;
  onDiscardDraft?: ((id: string) => void) | undefined;
  /** Drafts whose create is in flight: their discard controls stay disabled until it settles. */
  pendingDraftIds?: readonly string[] | undefined;
  /**
   * The Settled shelf's rows across every project, newest activity first. Empty hides the shelf;
   * the state itself is the server's `Task.state`, never a client fact.
   */
  settledRows?: readonly VisualTaskRow[] | undefined;
  /**
   * The Snoozed shelf's rows across every project, soonest wake first. Empty hides the shelf; the
   * wake time is the server's, and whether it applies now is the wake rule's answer.
   */
  snoozedRows?: readonly VisualTaskRow[] | undefined;
  /** The wake times the row menu offers, from the server's `snooze` config. */
  snoozePresets?: readonly SnoozePreset[] | undefined;
  /** The shell's clock, which the snooze menu resolves its choices against. */
  snoozeNow?: number | undefined;
  /** `null` means the user explicitly chose no task; `undefined` falls back to the first row. */
  selectedId: string | null | undefined;
  projectsLoaded: boolean;
  hasProjects?: boolean | undefined;
  tasksLoaded: boolean;
  failure: string | undefined;
  shortcut: VisualShortcut | undefined;
  /** `null` clears the selection, as a snoozed current row does when no other row is left. */
  onSelectTask: (id: string | null) => void;
  /** A real, safe path when the shell has one; absent in the review host. */
  onAddProject?: (() => void) | undefined;
  /** The main area's composer when a draft is open; otherwise the selected task or empty state. */
  main?: ReactNode | undefined;
  /** The task's identity row above the strip: project and title, never live state. */
  taskHeader?: ReactNode | undefined;
  /** Trailing actions aligned to the task header's right edge, after the identity. */
  taskHeaderActions?: ReactNode | undefined;
  /** One line above the whole working area: a refused action, never a tab-local error. */
  workingNotice?: ReactNode | undefined;
  /** The task's main tab strip, inside the 40 px chrome band. */
  chrome?: ReactNode | undefined;
  /** The companion group's column; it keeps its own strip and pane. */
  companion?: ReactNode | undefined;
  /** The working area owns its pane's padding; empty states keep the content inset. */
  mainFill?: boolean | undefined;
  /** While a draft is open no sidebar row is current. */
  composerOpen?: boolean | undefined;
  onNewTask?: (() => void) | undefined;
  /** Opens the native-conversation importer; absent in a host that cannot show the dialog. */
  onImportSession?: ((opener?: HTMLElement | null) => void) | undefined;
  /** Opens the one task and message search; absent in a host that cannot show the dialog. */
  onFindTask?: (() => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  /** The prefix action `new-task`/`find-task`/`settings`/`add-project`, for tooltips and keymap. */
  newTaskShortcut?: VisualShortcut | undefined;
  importSessionShortcut?: VisualShortcut | undefined;
  findTaskShortcut?: VisualShortcut | undefined;
  settingsShortcut?: VisualShortcut | undefined;
  addProjectShortcut?: VisualShortcut | undefined;
  /** `prefix w`: the list takes the keyboard; `prefix d`: settle or unsettle the current task. */
  focusSidebarShortcut?: VisualShortcut | undefined;
  /** `prefix ]` / `prefix [`: the keyboard visits the next/previous area rather than the pane. */
  nextAreaShortcut?: VisualShortcut | undefined;
  previousAreaShortcut?: VisualShortcut | undefined;
  settleShortcut?: VisualShortcut | undefined;
  /** `prefix space`: the palette; also usable while Settings pauses the rest of the keymap. */
  paletteShortcut?: VisualShortcut | undefined;
  /** True while Settings is open: only the palette's two-key sequence stays live. */
  paletteKeysEnabled?: boolean | undefined;
  /** What the working area's own dispatch says about the actions it owns. */
  taskActionAvailability?: Readonly<Partial<Record<ActionId, ActionAvailability>>> | undefined;
  /** Direct creation commands, already resolved from config; one listener handles all of them. */
  direct?: {
    bindings: Readonly<Record<DirectActionId, string | null>>;
    onAction: (action: DirectActionId) => void;
  };
  /** The working area's prefix actions, merged into the shell's one prefix listener. */
  prefixExtra?:
    | {
        bindings: Readonly<Record<string, string>>;
        onAction: (action: string) => void;
      }
    | undefined;
  /** False while a dialog, Settings or an in-flight create owns the keyboard. */
  prefixEnabled?: boolean | undefined;
  /** A row's secondary actions; absent when this host has no task store to act on. */
  taskActions?: VisualTaskActions | undefined;
  /** The same effective bindings the task menu shows in its shortcut cells. */
  renameShortcut?: VisualShortcut | undefined;
  removeShortcut?: VisualShortcut | undefined;
  /** The live connection and config surfaces, absent in the review host. */
  status?:
    | {
        connection: ConnectionState;
        onOpenConnection: (opener: HTMLElement) => void;
        /** Retries the socket now; the desktop bridge also re-reads its endpoint file. */
        onRetryConnection: () => void;
        onOpenConfigProblems: (opener?: HTMLElement) => void;
      }
    | undefined;
  /** The mounted rows, so a dialog closing after a removal can focus the row that takes over. */
  rowFocus?: Ref<VisualRowFocus> | undefined;
}
