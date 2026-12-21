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
  sidebarShelf: "corral.sidebar-shelf",
  sidebarSnoozedShelf: "corral.sidebar-snoozed-shelf",
  diffLayout: "corral.diff-layout",
  diffLineWrap: "corral.diff-line-wrap",
  diffFileTree: "corral.diff-file-tree",
  diffTreeWidth: "corral.diff-tree-width",
} as const;

export const SERVER_SCOPED_KEYS = {
  taskTabsPrefix: "corral.task-tabs.",
  chatDraftPrefix: "corral.chat-draft.",
  chatReviewCommentsPrefix: "corral.chat-review-comments.",
  taskDrafts: "corral.task-drafts",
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

/** One session's pending review comments attached to the composer draft. */
export function chatReviewCommentsKey(sessionId: string): string {
  return `${SERVER_SCOPED_KEYS.chatReviewCommentsPrefix}${sessionId}`;
}
