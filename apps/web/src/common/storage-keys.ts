import { SERVER_TARGET_STORAGE_KEY } from "@corral/client/bootstrap";

export { SERVER_TARGET_STORAGE_KEY };

/**
 * Every key this device writes to `localStorage` or `sessionStorage`, in one place with the scope
 * it belongs to: device-global state follows the device, server-scoped state belongs to one
 * server's entities (a `serverId` prefix is deferred to #389), and tab-scoped state lives only
 * until the tab closes. Keep new keys here rather than in the module that happens to write them.
 */
export const DEVICE_GLOBAL_KEYS = {
  appearance: "corral.appearance",
  visualSidebarWidth: "corral.visual-sidebar-width",
  visualSidebarHidden: "corral.visual-sidebar-hidden",
  companionWidth: "corral.companion-width",
  sidebarShelf: "corral.sidebar-shelf",
  sidebarSnoozedShelf: "corral.sidebar-snoozed-shelf",
} as const;

export const SERVER_SCOPED_KEYS = {
  taskTabsPrefix: "corral.task-tabs.",
  chatDraftPrefix: "corral.chat-draft.",
  taskDrafts: "corral.task-drafts",
  terminalChatRecovery: "corral.terminal-chat-recovery.v1",
  terminalChatRecoveryPrefix: "corral.terminal-chat-recovery.v2:",
} as const;

export const TAB_SCOPED_KEYS = {
  serverTarget: SERVER_TARGET_STORAGE_KEY,
} as const;

/** One task's split layout. */
export function taskTabsKey(taskId: string): string {
  return `${SERVER_SCOPED_KEYS.taskTabsPrefix}${taskId}`;
}

/** One session's unsent composer text. */
export function chatDraftKey(sessionId: string): string {
  return `${SERVER_SCOPED_KEYS.chatDraftPrefix}${sessionId}`;
}

/** One session's terminal-chat recovery entry; the id is encoded for a storage key. */
export function terminalChatRecoveryKey(sessionId: string): string {
  return `${SERVER_SCOPED_KEYS.terminalChatRecoveryPrefix}${encodeURIComponent(sessionId)}`;
}
