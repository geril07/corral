import type { CorralClient } from "@corral/client/corral-client";
import { describeSessionState } from "@corral/client/session-state";
import { chatUnavailableReason, describeError } from "@corral/client/rpc-errors";
import type { ActionId, ResolvedKeymap } from "@corral/client/resolve-keymap";
import { sessionLabels } from "@corral/client/session-labels";
import {
  COMPOSER_INLINE_ATTACHMENTS,
  COMPOSER_REVIEW_COMMENTS,
  MAX_REVIEW_COMMENTS_PER_MESSAGE,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import type { ClientConfig, LaunchProfile } from "@corral/protocol/config";
import type { FileScope, Session, Task, TerminalInfo, TerminalSize } from "@corral/protocol/rpc";
import type {
  ChatAssistantMessage,
  ChatSubagentDescriptor,
  ChatUserMessage,
} from "@corral/protocol/chat";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { variantChoiceOf } from "../../common/chat-variants.ts";
import { serializeComposerFileLink } from "../../common/composer-inline-tokens.ts";
import { useServerFeatures } from "../../common/hooks/use-server-features.ts";
import { copyText } from "../../common/lib/clipboard.ts";
import { isModKey } from "../../common/lib/link-activation.ts";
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
  pendingFiles,
  chatFeedback,
  chatTranscriptStore,
  draftLeftAfterSend,
  insertReviewCommentReference,
  prepareReviewCommentsPayload,
  reconcileTranscriptMemory,
  removeReviewCommentReferences,
  reviewCommentsStore,
  rewriteAttachmentContextIdsForSend,
  SubagentChatTab,
  subagentTitle,
  useChatSession,
  useChatSessionStores,
  useChatTurn,
  useSessionReviewComments,
  visibleUserText,
  type ChatFiles,
  type ChatSessionHandle,
  type ChatTranscriptStore,
  type StagedProviderSwitch,
  type SubagentOpenOptions,
} from "../chat/index.ts";
import {
  FileExplorer,
  FileViewer,
  reconcileReviewCommentsForFile,
  truncateReviewCommentContext,
  truncateReviewCommentExcerpt,
  truncateReviewCommentText,
  type FileReveal,
  type FileReviewCommentsProps,
  type OpenFileTarget,
  type ReviewFeedbackBarProps,
} from "../files/index.ts";
import { DiffViewer, type DiffReveal } from "../changes/index.ts";
import {
  actionAvailability as availabilityOf,
  bindingOf,
  type ActionAvailability,
} from "../keymap/index.ts";
import { useAppearance, type OpenLocation } from "../settings/index.ts";
import { describeLaunchError } from "../sessions/index.ts";
import { TerminalView } from "../terminal/index.ts";
import { useChatDrafts } from "./use-chat-drafts.ts";
import { useCompanionSplit, useTaskTabLayout } from "./use-task-tabs.ts";
import { useTaskShortcuts } from "./use-task-shortcuts.ts";
import { useTaskTabActions } from "./use-task-tab-actions.ts";
import { stageRequests, stageSwitchWithSettle } from "./stage-switch.ts";
import {
  activeTab,
  addTab,
  fileTabId,
  fileTabLabels,
  fileTargetGroup,
  openChangesTabLayout,
  openFileTabLayout,
  openFilesTabLayout,
  openSubagentTabLayout,
  pinFileTabLayout,
  previewFileTabLayout,
  retitleTab,
  tabId,
  tabNumber,
  tabsInGroup,
  focusGroup as focusLayoutGroup,
  type TaskTab,
  type TaskTabGroup,
} from "./task-tabs.ts";
import { TaskDialogs, type DialogOrigin, type DialogState } from "./task-dialogs.tsx";
import { TaskTabAdd } from "./task-tab-add.tsx";
import { type ChatDriverInfo, TaskSessionSurface } from "./task-session-surface.tsx";
import { TaskTabStrip, terminalLabel } from "./task-tab-strip.tsx";

type OpenFileOptions = OpenFileTarget & { group?: TaskTabGroup | undefined };

const DEFAULT_SIZE: TerminalSize = { cols: 80, rows: 24 };
const MAIN_PANE_ID = "task-main-pane";
const COMPANION_PANE_ID = "task-companion-pane";
const NEVER_SUBSCRIBE = () => () => {};
const EMPTY_CHANGED_PATHS: ReadonlySet<string> = new Set();
const EMPTY_CHANGES_STATE: ReturnType<CorralClient["changes"]["getSnapshot"]> = {
  loaded: false,
  failed: false,
  byTask: new Map(),
};

/**
 * Whether a running session is mid-turn. Prefers the live chat store snapshot when mounted; when
 * the chat tab is hidden (not mounted in either group), falls back to the server-reported session
 * status so callers still treat an active or blocked turn as working.
 */
function isSessionWorking(
  snapshot: ReturnType<ChatSessionHandle["store"]["getSnapshot"]> | null,
  session: Session | undefined,
): boolean {
  if (session?.state !== "running") return false;
  if (snapshot !== null) return snapshot.state.turn === "working";
  return session.status?.state === "working" || session.status?.state === "blocked";
}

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
  /** The trailing Files and Diff actions in the task header. */
  headerActions: ReactNode;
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
  drivers: readonly ChatDriverInfo[];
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
        readonly query?: string | undefined;
        readonly nonce: number;
      }
    | undefined;
}): TaskWorkspaceController {
  const ofTask = useMemo(
    () => (task === undefined ? [] : sessions.filter((session) => session.taskId === task.id)),
    [sessions, task],
  );
  // A terminal id whose tab was just added: the watch may not list it for a frame, and
  // reconciliation must not treat that gap as closed elsewhere.
  const pendingTerminals = useRef(new Set<string>());
  const { layout, change, changeFor } = useTaskTabLayout(
    task,
    sessions,
    terminals,
    terminalsLoaded,
    pendingTerminals,
  );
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
  const { appearance } = useAppearance();
  const openLocationRef = useRef<OpenLocation>(appearance.openLocation);
  useLayoutEffect(() => {
    openLocationRef.current = appearance.openLocation;
  }, [appearance.openLocation]);
  const [fileReveals, setFileReveals] = useState<
    { taskId: string | undefined; byTab: ReadonlyMap<string, FileReveal> } | undefined
  >(undefined);
  const [changesReveal, setChangesReveal] = useState<
    { taskId: string | undefined; value: DiffReveal | undefined } | undefined
  >(undefined);
  const [diffSummaryState, setDiffSummaryState] = useState<
    { taskId: string | undefined; summary: string } | undefined
  >(undefined);
  const revealCounter = useRef(0);
  const clearChangesReveal = useCallback((revealId: DiffReveal["revealId"]) => {
    setChangesReveal((current) => {
      if (current === undefined || current.value?.revealId !== revealId) return current;
      return { ...current, value: undefined };
    });
  }, []);
  const setFileReveal = useCallback((id: string, nextReveal: FileReveal | undefined) => {
    const ownerTask = taskIdRef.current;
    if (ownerTask === undefined) return;
    setFileReveals((current) => {
      const base = current?.taskId === ownerTask ? current.byTab : undefined;
      const byTab = new Map(base);
      if (nextReveal === undefined) {
        if (!byTab.has(id)) return current;
        byTab.delete(id);
      } else {
        byTab.set(id, nextReveal);
      }
      return { taskId: ownerTask, byTab };
    });
  }, []);
  const clearFileReveal = useCallback((id: string, revealId: FileReveal["revealId"]) => {
    setFileReveals((current) => {
      if (current === undefined || current.taskId !== taskIdRef.current) return current;
      const existing = current.byTab.get(id);
      if (existing?.revealId !== revealId) return current;
      const byTab = new Map(current.byTab);
      byTab.delete(id);
      return { taskId: current.taskId, byTab };
    });
  }, []);
  const chatDrafts = useChatDrafts();
  const connected = useSyncExternalStore(
    client.connection.state.subscribe,
    () => client.connection.state.getSnapshot().status === "connected",
  );
  const serverFeatures = useServerFeatures(client);
  const inlineAttachmentsEnabled = serverFeatures?.includes(COMPOSER_INLINE_ATTACHMENTS) === true;
  const reviewCommentsEnabled = serverFeatures?.includes(COMPOSER_REVIEW_COMMENTS) === true;
  const changesState = useSyncExternalStore(
    client.changes?.subscribe ?? NEVER_SUBSCRIBE,
    () => client.changes?.getSnapshot() ?? EMPTY_CHANGES_STATE,
  );
  const changedPaths = useMemo(() => {
    if (taskId === undefined) return EMPTY_CHANGED_PATHS;
    const snapshot = changesState.byTask.get(taskId);
    if (snapshot === undefined || snapshot.files.length === 0) return EMPTY_CHANGED_PATHS;
    return new Set(snapshot.files.map((file) => file.path));
  }, [changesState, taskId]);
  const reportDiffSummary = useCallback((summary: string) => {
    const currentTask = taskIdRef.current;
    if (currentTask === undefined) return;
    setDiffSummaryState((current) =>
      current?.taskId === currentTask && current.summary === summary
        ? current
        : { taskId: currentTask, summary },
    );
  }, []);
  const primarySessionId = task?.primarySessionId ?? undefined;
  const primaryReviewComments = useSessionReviewComments(primarySessionId);
  const diffReviewComments = useMemo(
    () => primaryReviewComments.filter((record) => record.source === "diff"),
    [primaryReviewComments],
  );
  const [sendingFeedback, setSendingFeedback] = useState(false);
  const sendingFeedbackRef = useRef(false);

  // Bidirectional sync: removing a review comment from the store strips its inline chip from the draft.
  useEffect(
    () =>
      reviewCommentsStore.onRemove((sessionId, removedIds) => {
        chatDrafts.change(sessionId, (current) =>
          removeReviewCommentReferences(current, removedIds),
        );
      }),
    [chatDrafts],
  );

  const addReviewComment = useCallback(
    (record: ReviewCommentRecord): boolean => {
      if (primarySessionId === undefined) return false;
      const existing = reviewCommentsStore.get(primarySessionId);
      const isUpdate = existing.some((entry) => entry.id === record.id);
      if (!isUpdate && existing.length >= MAX_REVIEW_COMMENTS_PER_MESSAGE) {
        toast.add({
          title: `Maximum of ${MAX_REVIEW_COMMENTS_PER_MESSAGE} review comments per message reached.`,
          type: "error",
          priority: "high",
        });
        return false;
      }
      const bounded: ReviewCommentRecord = {
        ...record,
        comment: truncateReviewCommentText(record.comment),
        excerpt: truncateReviewCommentExcerpt(record.excerpt),
        ...(record.contextBefore === undefined
          ? {}
          : { contextBefore: truncateReviewCommentContext(record.contextBefore, "end") }),
        ...(record.contextAfter === undefined
          ? {}
          : { contextAfter: truncateReviewCommentContext(record.contextAfter, "start") }),
      };
      reviewCommentsStore.add(primarySessionId, bounded);
      chatDrafts.change(primarySessionId, (current) =>
        insertReviewCommentReference(current, bounded),
      );
      return true;
    },
    [chatDrafts, primarySessionId],
  );

  const editReviewComment = useCallback(
    (id: string, nextComment: string) => {
      if (primarySessionId === undefined) return;
      const boundedComment = truncateReviewCommentText(nextComment);
      reviewCommentsStore.update(primarySessionId, id, (current) => ({
        ...current,
        comment: boundedComment,
      }));
    },
    [primarySessionId],
  );

  const deleteReviewComment = useCallback(
    (id: string) => {
      if (primarySessionId === undefined) return;
      reviewCommentsStore.remove(primarySessionId, id);
    },
    [primarySessionId],
  );

  const reconcileFileComments = useCallback(
    (filePath: string, fileText: string, truncated?: boolean) => {
      if (primarySessionId === undefined) return;
      const current = reviewCommentsStore.get(primarySessionId);
      const result = reconcileReviewCommentsForFile(current, filePath, fileText, { truncated });
      if (!result.changed) return;
      for (const updated of result.updates) {
        reviewCommentsStore.update(primarySessionId, updated.id, () => updated);
      }
    },
    [primarySessionId],
  );

  const reconcileDiffComments = useCallback(
    (updates: readonly ReviewCommentRecord[]) => {
      if (primarySessionId === undefined || updates.length === 0) return;
      for (const updated of updates) {
        reviewCommentsStore.update(primarySessionId, updated.id, (current) => {
          const {
            outdated: _outdated,
            contextBefore: _before,
            contextAfter: _after,
            ...rest
          } = current;
          return {
            ...rest,
            ...(updated.startLine === undefined ? {} : { startLine: updated.startLine }),
            ...(updated.endLine === undefined ? {} : { endLine: updated.endLine }),
            ...(updated.excerpt !== current.excerpt ? { excerpt: updated.excerpt } : {}),
            ...(updated.contextBefore === undefined
              ? {}
              : { contextBefore: updated.contextBefore }),
            ...(updated.contextAfter === undefined ? {} : { contextAfter: updated.contextAfter }),
            ...(updated.outdated === true ? { outdated: true } : {}),
          };
        });
      }
    },
    [primarySessionId],
  );

  const focusSessionComposer = useCallback((sessionId: string) => {
    requestAnimationFrame(() => {
      const field = document.querySelector<HTMLElement>(
        `textarea[data-session-id="${CSS.escape(sessionId)}"], [contenteditable="true"][data-session-id="${CSS.escape(sessionId)}"]`,
      );
      if (field instanceof HTMLTextAreaElement) {
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      } else if (field !== null) {
        field.focus();
        const selection = window.getSelection();
        if (selection !== null) {
          const range = document.createRange();
          range.selectNodeContents(field);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
      }
    });
  }, []);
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
  const stageSessionSwitch = useCallback(
    async (sessionId: string, next: StagedProviderSwitch | null) => {
      await stageSwitchWithSettle({
        sessionId,
        next,
        pending: stageRequests,
        set: setStagedSwitch,
        request: (target) => client.connection.api.chat.stageSwitch({ sessionId, target }),
      });
    },
    [client, setStagedSwitch],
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
  useLayoutEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- an alert belongs to the task that raised it; switching tasks drops it instead of restoring it on return.
    setFailureState((current) =>
      current === undefined || current.taskId === taskId ? current : undefined,
    );
  }, [taskId]);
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
  const labels = useMemo(() => sessionLabels(ofTask), [ofTask]);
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
  const chatStores = useChatSessionStores(client, mainSession, companionSession);
  const mainChat = useChatSession(
    client,
    mainSession,
    mainSession === undefined ? undefined : chatStores.get(mainSession.id),
  );
  const companionChat = useChatSession(
    client,
    companionSession,
    companionSession === undefined ? undefined : chatStores.get(companionSession.id),
  );
  const actionGroup = focusGroup;
  const focusedSession = actionGroup === "main" ? mainSession : companionSession;
  const focusedTerminal = actionGroup === "main" ? mainTerminal : companionTerminal;
  const focusedChat = actionGroup === "main" ? mainChat : companionChat;
  const focusedTab = layout === undefined ? undefined : activeTab(layout, focusGroup);
  const focusedTurn = useChatTurn(
    focusedSession?.state === "running" ? focusedChat?.store : undefined,
  );

  const openedHit = useRef<typeof reveal>(undefined);
  const revealForTask = reveal !== undefined && task?.id === reveal.taskId ? reveal : undefined;
  // A search hit may name a session that is not on screen; opening its tab keeps the jump one
  // action from the palette rather than asking the user to find the conversation first.
  useEffect(() => {
    if (revealForTask === undefined || layout === undefined || task === undefined) return;
    if (openedHit.current === revealForTask) return;
    openedHit.current = revealForTask;
    changeFor({ id: task.id, primarySessionId: task.primarySessionId }, (current) =>
      addTab(current, {
        kind: "session",
        sessionId: revealForTask.sessionId,
        group: current.focused,
      }),
    );
  }, [changeFor, layout, revealForTask, task]);
  const handledHit = useRef<typeof reveal>(undefined);
  // A hit inside a child conversation opens that child as its own tab, the same surface as a click
  // on its row; the tab names itself once the child loads.
  useEffect(() => {
    const hit = revealForTask !== handledHit.current ? revealForTask : undefined;
    if (hit === undefined) return;
    handledHit.current = hit;
    const subagentId = hit.subagentId;
    if (subagentId === null || task === undefined) return;
    const owner = { id: task.id, primarySessionId: task.primarySessionId };
    changeFor(owner, (current) =>
      addTab(current, {
        kind: "subagent",
        sessionId: hit.sessionId,
        subagentId,
        group: current.focused,
      }),
    );
  }, [changeFor, revealForTask, task]);

  const chatFor = (session: Session | undefined) =>
    session === undefined
      ? undefined
      : session.id === mainSession?.id
        ? mainChat
        : session.id === companionSession?.id
          ? companionChat
          : undefined;
  const chatTurnOf = (session: Session) =>
    session.state === "running"
      ? (chatFor(session)?.store.getSnapshot().state.turn ?? "idle")
      : "idle";

  const report = useCallback(
    (error: unknown) => {
      setFailure(describeLaunchError(error) ?? describeError(error));
    },
    [setFailure],
  );

  const reportFirstTurnError = useCallback(
    (session: Session, error: unknown) => {
      const message = describeLaunchError(error) ?? describeError(error);
      const latest =
        client.sessions.getSnapshot().sessions.find((candidate) => candidate.id === session.id) ??
        session;
      const pendingError = latest.pendingFirstTurn?.error ?? null;
      // The stopped notice already renders the kept turn's persisted failure, and a launch
      // failure writes the same sentence to `pendingFirstTurn.error`.
      if (
        pendingError !== null &&
        (pendingError === message || chatUnavailableReason(error) === "exited")
      )
        return;
      report(error);
    },
    [client, report],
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
  });
  const { markPendingTerminal } = tabActions;

  const copyFilePath = useCallback((path: string) => {
    void copyText(path, "Path copied").then((outcome) => {
      const failed = outcome.outcome === "refused";
      toast.add({
        title: outcome.message,
        type: failed ? "error" : "success",
        priority: failed ? "high" : "low",
        timeout: 3000,
      });
    });
  }, []);

  const openFileInEditor = useCallback(
    async (scope: FileScope, path: string) => {
      if (task === undefined) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      try {
        const opened = await client.connection.api.files.openEditor({
          scope,
          path,
          size: fitSize.current,
        });
        markPendingTerminal(opened.terminalId);
        changeFor(owner, (current) =>
          addTab(current, {
            kind: "terminal",
            terminalId: opened.terminalId,
            group: current.focused,
          }),
        );
      } catch (error) {
        if (taskIdRef.current === owner.id) report(error);
      }
    },
    [changeFor, client, markPendingTerminal, report, task],
  );

  const newTerminalBinding = bindingOf(keymap, "new-terminal");
  const openFilesBinding = bindingOf(keymap, "open-files");
  const openChangesBinding = bindingOf(keymap, "open-changes");
  const findFileBinding = bindingOf(keymap, "find-file");
  const newTerminalShortcut = useMemo(
    () =>
      newTerminalBinding === null
        ? undefined
        : { prefix: keymap.prefix, binding: newTerminalBinding },
    [keymap.prefix, newTerminalBinding],
  );
  const openFilesShortcut = useMemo(
    () =>
      openFilesBinding === null ? undefined : { prefix: keymap.prefix, binding: openFilesBinding },
    [keymap.prefix, openFilesBinding],
  );
  const openChangesShortcut = useMemo(
    () =>
      openChangesBinding === null
        ? undefined
        : { prefix: keymap.prefix, binding: openChangesBinding },
    [keymap.prefix, openChangesBinding],
  );
  const findFileShortcut = useMemo(
    () =>
      findFileBinding === null ? undefined : { prefix: keymap.prefix, binding: findFileBinding },
    [keymap.prefix, findFileBinding],
  );

  /**
   * Opens or focuses a `file` tab using the device's open location and Scheme X target group.
   * Stage 2's chat links and Quick Open can call this directly.
   */
  const openFileTab = useCallback(
    (path: string, options: OpenFileOptions = {}) => {
      if (task === undefined) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      const id = fileTabId(path, options.sessionId);
      const explicitGroup = options.group;
      let targetGroup: TaskTabGroup = "main";
      changeFor(owner, (current) => {
        const group =
          explicitGroup === undefined
            ? fileTargetGroup(current.focused, openLocationRef.current, options.alternate === true)
            : options.alternate === true
              ? explicitGroup === "main"
                ? "companion"
                : "main"
              : explicitGroup;
        const existing = current.tabs.find((tab) => tabId(tab) === id);
        const moveExisting = explicitGroup !== undefined || options.alternate === true;
        if (options.preview === true) {
          targetGroup =
            explicitGroup === undefined && existing !== undefined && options.alternate !== true
              ? existing.group
              : group;
          return previewFileTabLayout(
            current,
            {
              path,
              ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
            },
            group,
            { moveExisting },
          );
        }
        targetGroup =
          explicitGroup === undefined && existing !== undefined && options.alternate !== true
            ? existing.group
            : group;
        return openFileTabLayout(
          current,
          {
            path,
            ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
          },
          group,
          { moveExisting },
        );
      });
      if (options.line === undefined) {
        setFileReveal(id, undefined);
      } else {
        revealCounter.current += 1;
        setFileReveal(id, {
          line: options.line,
          ...(options.endLine === undefined ? {} : { endLine: options.endLine }),
          revealId: revealCounter.current,
        });
      }
      if (taskIdRef.current === owner.id) focusPane(targetGroup, id);
    },
    [changeFor, focusPane, setFileReveal, task],
  );

  const pinFileTab = useCallback(
    (id: string) => {
      if (task === undefined) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      changeFor(owner, (current) => pinFileTabLayout(current, id));
    },
    [changeFor, task],
  );

  const openChangesTab = useCallback(
    (
      options: {
        path?: string | undefined;
        alternate?: boolean | undefined;
        group?: TaskTabGroup | undefined;
      } = {},
    ) => {
      if (task === undefined) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      const explicitGroup = options.group;
      let targetGroup: TaskTabGroup = "main";
      changeFor(owner, (current) => {
        const group =
          explicitGroup ??
          fileTargetGroup(current.focused, openLocationRef.current, options.alternate === true);
        const existing = current.tabs.find((tab) => tabId(tab) === "changes");
        targetGroup =
          explicitGroup ??
          (existing !== undefined && options.alternate !== true ? existing.group : group);
        return openChangesTabLayout(current, group, {
          moveExisting: explicitGroup !== undefined || options.alternate === true,
        });
      });
      if (options.path !== undefined) {
        revealCounter.current += 1;
        setChangesReveal({
          taskId: owner.id,
          value: { path: options.path, revealId: revealCounter.current },
        });
      }
      if (taskIdRef.current === owner.id) focusPane(targetGroup, "changes");
    },
    [changeFor, focusPane, task],
  );

  const openFilesTab = useCallback(
    (options: { alternate?: boolean | undefined; group?: TaskTabGroup | undefined } = {}) => {
      if (task === undefined) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      const explicitGroup = options.group;
      let targetGroup: TaskTabGroup = "main";
      changeFor(owner, (current) => {
        const group =
          explicitGroup ??
          fileTargetGroup(current.focused, openLocationRef.current, options.alternate === true);
        const existing = current.tabs.find((tab) => tabId(tab) === "files");
        targetGroup =
          explicitGroup ??
          (existing !== undefined && options.alternate !== true ? existing.group : group);
        return openFilesTabLayout(current, group, {
          moveExisting: explicitGroup !== undefined || options.alternate === true,
        });
      });
      if (taskIdRef.current === owner.id) focusPane(targetGroup, "files");
    },
    [changeFor, focusPane, task],
  );

  const addFileToChat = useCallback(
    (path: string) => {
      if (primarySessionId === undefined) return;
      const mention = `${serializeComposerFileLink(path)} `;
      chatDrafts.change(primarySessionId, (current) => {
        if (current === "") return mention;
        return `${current}${/\s$/.test(current) ? "" : " "}${mention}`;
      });
    },
    [chatDrafts, primarySessionId],
  );

  // A chat link belongs to the session whose conversation wrote it: preview, read and the editor
  // use that session's launch directory, never the task's current (possibly attached) checkout.
  // Any session can ask, because a subagent tab shows a child of a session that is not on screen.
  const chatFiles = useCallback(
    (session: Session | undefined): ChatFiles | undefined => {
      if (session === undefined || task === undefined) return undefined;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      const scope = { sessionId: session.id };
      return {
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
        openFile: (path, options) => {
          openFileTab(path, {
            ...(options?.line === undefined ? {} : { line: options.line }),
            ...(options?.endLine === undefined ? {} : { endLine: options.endLine }),
            ...(options?.alternate === true ? { alternate: true } : {}),
            sessionId: session.id,
          });
        },
        copyPath: copyFilePath,
        openLocation: appearance.openLocation,
        changedPaths,
        openDiff: (path) => openChangesTab({ path }),
      };
    },
    [
      appearance.openLocation,
      changeFor,
      changedPaths,
      client,
      copyFilePath,
      markPendingTerminal,
      openChangesTab,
      openFileTab,
      task,
    ],
  );

  const focusSessionPane = useCallback(
    (session: Session) => {
      focusPane(session.id === companionSession?.id ? "companion" : "main");
    },
    [companionSession, focusPane],
  );

  // A subagent's conversation is a tab of its own, opened beside the parent when the split is
  // already there; the tab strip, not a panel inside the chat, is the way in and out.
  const openSubagentTab = useCallback(
    (session: Session, agent: ChatSubagentDescriptor, options?: SubagentOpenOptions) => {
      if (task === undefined) return;
      const owner = { id: task.id, primarySessionId: task.primarySessionId };
      const id = tabId({
        kind: "subagent",
        sessionId: session.id,
        subagentId: agent.id,
        group: "main",
      });
      let targetGroup: TaskTabGroup = "main";
      changeFor(owner, (current) => {
        const group = fileTargetGroup(
          current.focused,
          openLocationRef.current,
          options?.alternate === true,
        );
        const existing = current.tabs.find((tab) => tabId(tab) === id);
        targetGroup =
          existing !== undefined && options?.alternate !== true ? existing.group : group;
        return openSubagentTabLayout(
          current,
          {
            sessionId: session.id,
            subagentId: agent.id,
            title: subagentTitle(agent),
            agentKind: agent.kind,
          },
          group,
          { moveExisting: options?.alternate === true },
        );
      });
      if (taskIdRef.current === owner.id) focusPane(targetGroup, id);
    },
    [changeFor, focusPane, task],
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

  const sourceLabel = useCallback(
    (session: Session) =>
      [task?.title, labels.get(session.id) ?? "Chat"].filter(Boolean).join(" · "),
    [task?.title, labels],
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
        chatFeedback(session.id, sourceLabel(session))("reload agent", error, "reload");
      }
    },
    [client, companionChat, companionSession, mainChat, mainSession, sourceLabel, setFailure],
  );

  const abort = useCallback(async () => {
    if (focusedChat === undefined || focusedSession === undefined) return;
    setFailure(undefined);
    try {
      await focusedChat.abort();
    } catch (error) {
      chatFeedback(focusedSession.id, sourceLabel(focusedSession))("stop turn", error);
    }
  }, [focusedChat, focusedSession, sourceLabel, setFailure]);

  const forks = useRef(new Set<string>());
  const forkMessage = async (chat: ChatSessionHandle, item: ChatAssistantMessage) => {
    const { epoch } = chat.store.getSnapshot();
    if (epoch === null || forks.current.has(epoch)) return;
    forks.current.add(epoch);
    setFailure(undefined);
    try {
      const output = await chat.fork(
        item.id,
        epoch,
        task === undefined ? undefined : `${task.title} (fork)`,
      );
      if (taskIdRef.current === taskId) onForkedTask?.(output.task);
    } catch (error) {
      if (!branchRefusal(error)) {
        client.tasks.retry();
        await chat.reloadTranscript().catch(() => chat.refresh());
        if (taskIdRef.current === taskId)
          setFailure("Fork outcome unknown. Check the task list before forking again.");
      } else if (taskIdRef.current === taskId) report(error);
    } finally {
      forks.current.delete(epoch);
    }
  };

  const requestRewind = (session: Session, item: ChatUserMessage) => {
    const epoch = chatFor(session)?.store.getSnapshot().epoch;
    if (epoch == null) return;
    setFailure(undefined);
    setDialog({
      kind: "chat-rewind",
      session,
      itemId: item.id,
      epoch,
      prompt: [
        visibleUserText(item.text),
        ...(item.attachments ?? []).map((file) => file.filename ?? "Attachment"),
      ]
        .filter(Boolean)
        .join("\n"),
    });
  };

  const confirmRewind = async (session: Session, itemId: string, epoch: string) => {
    const chat = chatFor(session);
    const snapshot = chat?.store.getSnapshot();
    const prompt = snapshot?.items.find((item) => item.id === itemId);
    if (!chat || snapshot?.epoch !== epoch || prompt?.kind !== "user-message")
      throw new Error("History changed. Select the prompt again.");
    const files = pendingFiles(session.id);
    const refs = prompt.attachments ?? [];
    if (
      refs.length &&
      drivers.find((candidate) => candidate.kind === session.kind)?.attachments === false
    )
      throw new Error("Attachments are not supported.");
    files.checkRestore(refs);
    await Promise.all(
      refs.map(async (ref) => URL.revokeObjectURL(await chat.attachments.preview(ref))),
    );
    const { restored } = await chat.rewind(itemId, epoch).catch(async (error: unknown) => {
      const code = branchRefusal(error);
      if (!code || code === "STALE_EPOCH")
        await chat.reloadTranscript().catch(() => chat.refresh());
      if (!code)
        throw new Error("Edit outcome unknown. Check the conversation before editing again.");
      throw error;
    });
    files.append(restored.attachments);
    if (restored.reviewComments !== undefined && restored.reviewComments.length > 0) {
      reviewCommentsStore.addMany(session.id, restored.reviewComments);
    }
    chatDrafts.change(session.id, (current) =>
      [current, visibleUserText(restored.text)].filter(Boolean).join("\n\n"),
    );
    if (taskIdRef.current === taskId) {
      setDialog(undefined);
      focusSessionComposer(session.id);
    }
    await chat
      .reloadTranscript()
      .catch((error: unknown) =>
        chatFeedback(session.id, sourceLabel(session))("refresh history", error),
      );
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

  // The composer's level menu applies one level or variant directly; the picker stays the path
  // for browsing another model's levels.
  const chooseSessionLevel = useCallback(
    async (session: Session | undefined, level: string): Promise<void> => {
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
      const state = chat.store.getSnapshot().state;
      const model = state.selection?.model ?? state.model;
      if (model === null) return;
      const variants = drivers.find((driver) => driver.kind === session.kind)?.variants === true;
      try {
        if (variants) {
          await chat.setModel(
            { provider: model.provider, id: model.id },
            undefined,
            variantChoiceOf(level),
          );
        } else {
          await chat.setReasoning(level);
        }
      } catch (error) {
        report(error);
      }
    },
    [companionChat, companionSession?.id, drivers, mainChat, mainSession?.id, report, setFailure],
  );

  const renameSession = useCallback(
    (session: Session, origin: DialogOrigin) => {
      setDialog({
        kind: "rename",
        target: {
          type: "session",
          id: session.id,
          name: labels.get(session.id) ?? "Chat",
          value: session.label ?? "",
        },
        origin,
      });
    },
    [labels, setDialog],
  );

  const renameTerminal = useCallback(
    (terminal: TerminalInfo, origin: DialogOrigin) => {
      setDialog({
        kind: "rename",
        target: {
          type: "terminal",
          id: terminal.id,
          name: terminalLabel(terminal),
          value: terminal.label ?? "",
        },
        origin,
      });
    },
    [setDialog],
  );

  const hasTask = task !== undefined;
  const { prefix, actionAvailability } = useTaskShortcuts({
    keymap,
    hasTask,
    layout,
    focusGroup,
    focusedSession,
    focusedTerminal,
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
        else if (focusedTerminal !== undefined) renameTerminal(focusedTerminal, "key");
      },
      selectSessionNumber: tabActions.selectNumber,
      findFile: () => setDialog({ kind: "find-file" }),
      openChanges: () => openChangesTab(),
      openFiles: () => openFilesTab(),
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
  const fileLabels = useMemo(() => {
    if (layout === undefined) return new Map<string, string>();
    return fileTabLabels(
      layout.tabs.flatMap((tab) =>
        tab.kind === "file" && tab.path !== undefined ? [{ id: tabId(tab), path: tab.path }] : [],
      ),
    );
  }, [layout]);
  const fileTabScope = (tab: TaskTab): FileScope | undefined => {
    if (tab.sessionId !== undefined) return { sessionId: tab.sessionId };
    return task === undefined
      ? undefined
      : { taskId: task.id, workspaceRevision: task.workspaceRevision };
  };

  const sessionItems = (group: TaskTabGroup): VisualTabItem[] => {
    if (layout === undefined) return [];
    const paneId = group === "main" ? MAIN_PANE_ID : COMPANION_PANE_ID;
    return tabsInGroup(layout, group).flatMap((tab): VisualTabItem[] => {
      const id = tabId(tab);
      if (tab.kind === "session") {
        const session = sessionById.get(tab.sessionId ?? "");
        if (session === undefined) return [];
        const described = describeSessionState(session);
        const label = labels.get(session.id) ?? "Chat";
        return [
          {
            id,
            kind: "session" as const,
            label,
            menuLabel: `Session actions for ${label}`,
            number: tabNumber(layout, id),
            agentKind: session.kind,
            selected: layout.active[group] === id,
            canClose: session.id !== task?.primarySessionId,
            paneId,
            menu: (
              <>
                {session.pendingFirstTurn == null && (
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
              </>
            ),
          },
        ];
      }
      if (tab.kind === "subagent") {
        const label = tab.title ?? "Subagent";
        return [
          {
            id,
            kind: "session" as const,
            label,
            number: tabNumber(layout, id),
            agentKind: tab.agentKind,
            selected: layout.active[group] === id,
            canClose: true,
            title: label,
            paneId,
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
            number: tabNumber(layout, id),
            selected: layout.active[group] === id,
            canClose: true,
            title: terminal.exit === null ? label : `${label} · exited`,
            paneId,
            menu: (
              <DropdownMenuItem onClick={() => renameTerminal(terminal, "menu")}>
                Rename…
              </DropdownMenuItem>
            ),
          },
        ];
      }
      if (tab.kind === "files") {
        return [
          {
            id,
            kind: "files" as const,
            label: "Files",
            menuLabel: "Files actions",
            tooltip: task?.workspacePath,
            selected: layout.active[group] === id,
            canClose: true,
            paneId,
            menu: (
              <>
                <DropdownMenuItem
                  onClick={() => tabActions.moveTo(id, group === "main" ? "companion" : "main")}
                >
                  Move to other group
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void tabActions.close(id)}>Close</DropdownMenuItem>
              </>
            ),
          },
        ];
      }
      if (tab.kind === "changes") {
        const watchedChanges = task === undefined ? undefined : changesState.byTask.get(task.id);
        const fallback =
          watchedChanges?.base.label !== undefined && watchedChanges.base.label !== "unreadable"
            ? `Branch vs ${watchedChanges.base.label}`
            : undefined;
        const summary =
          diffSummaryState !== undefined && diffSummaryState.taskId === task?.id
            ? diffSummaryState.summary
            : fallback;
        const tooltip = summary === undefined ? "Diff" : `Diff · ${summary}`;
        return [
          {
            id,
            kind: "changes" as const,
            label: "Diff",
            menuLabel: "Diff actions",
            tooltip,
            selected: layout.active[group] === id,
            canClose: true,
            paneId,
            menu: (
              <>
                <DropdownMenuItem
                  onClick={() => tabActions.moveTo(id, group === "main" ? "companion" : "main")}
                >
                  Move to other group
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => void tabActions.close(id)}>Close</DropdownMenuItem>
              </>
            ),
          },
        ];
      }
      const path = tab.path ?? "";
      const label = fileLabels.get(id) ?? path;
      const scope = fileTabScope(tab);
      return [
        {
          id,
          kind: "file" as const,
          label,
          menuLabel: `File actions for ${label}`,
          tooltip: path,
          filePath: path,
          preview: tab.preview === true,
          number: tabNumber(layout, id),
          selected: layout.active[group] === id,
          canClose: true,
          paneId,
          menu: (
            <>
              {tab.preview === true && (
                <DropdownMenuItem onClick={() => pinFileTab(id)}>Keep open</DropdownMenuItem>
              )}
              <DropdownMenuItem
                onClick={() => {
                  if (scope !== undefined) void openFileInEditor(scope, path);
                }}
              >
                Open in editor
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => copyFilePath(path)}>Copy path</DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => tabActions.moveTo(id, group === "main" ? "companion" : "main")}
              >
                Move to other group
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void tabActions.close(id)}>Close</DropdownMenuItem>
            </>
          ),
        },
      ];
    });
  };

  const addSessionControl = (group: TaskTabGroup) => (
    <TaskTabAdd
      position={position}
      newTerminalShortcut={newTerminalShortcut}
      openFilesShortcut={openFilesShortcut}
      openChangesShortcut={openChangesShortcut}
      findFileShortcut={findFileShortcut}
      onNewTerminal={() => void tabActions.startShell(group)}
      onOpenFiles={() => openFilesTab({ group })}
      onOpenChanges={() => openChangesTab({ group })}
      onFindFile={() => setDialog({ kind: "find-file", group })}
    />
  );

  const strip = (group: TaskTabGroup) => {
    return (
      <TaskTabStrip
        group={group}
        position={position}
        items={sessionItems(group)}
        add={addSessionControl(group)}
        canMaximize={mainHasTabs && companionHasTabs}
        expanded={layout?.expanded === group}
        onToggleGroup={() => tabActions.toggleGroup(group)}
        onSelect={tabActions.select}
        onClose={(id) => void tabActions.close(id)}
        onPin={pinFileTab}
      />
    );
  };

  const sessionSurface = (session: Session, group: TaskTabGroup) => {
    const chat = chatFor(session);
    return (
      <TaskSessionSurface
        key={session.id}
        client={client}
        session={session}
        hasInitialPrompt={task?.primarySessionId === session.id && !!task.prompt}
        autoFocus={autoFocusIn(group)}
        chat={chat}
        files={chatFiles(session)}
        memory={memories.get(session.id) ?? chatTranscriptStore()}
        draft={chatDrafts.get(session.id)}
        onDraftChange={(update) => chatDrafts.change(session.id, update)}
        driver={drivers.find((candidate) => candidate.kind === session.kind)}
        chatLabel={sourceLabel(session)}
        canChooseAgent={canChooseAgent}
        stagedSwitch={stagedSwitches.get(session.id) ?? null}
        stagedProfiles={profiles}
        stagedAcpAgents={config.acpAgents}
        onStageSwitch={(next) => stageSessionSwitch(session.id, next)}
        onCancelStagedSwitch={() => {
          void stageSessionSwitch(session.id, null).catch(report);
        }}
        onRetryFirstTurn={() => {
          setFailure(undefined);
          void chat
            ?.retryFirstTurn()
            .then(() => focusSessionPane(session))
            .catch((error: unknown) => reportFirstTurnError(session, error));
        }}
        onChangeFirstTurnTarget={() => changeFirstTurnTarget(session)}
        onRestart={() => void restartSession(session)}
        modelAnchor={group === "main" ? mainModelAnchor : companionModelAnchor}
        reasoningAnchor={group === "main" ? mainReasoningAnchor : companionReasoningAnchor}
        onChangeModel={() => openModelPicker(session)}
        onChangeReasoning={() => openReasoningPicker(session)}
        onChooseLevel={(level) => chooseSessionLevel(session, level)}
        reveal={revealForTask?.sessionId === session.id ? revealForTask : undefined}
        onForkMessage={chat && ((item) => forkMessage(chat, item))}
        onRewindMessage={(item) => requestRewind(session, item)}
        onOpenSubagent={(agent, options) => openSubagentTab(session, agent, options)}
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

  const primarySession =
    primarySessionId === undefined ? undefined : sessionById.get(primarySessionId);
  const primaryChat = chatFor(primarySession);
  const primarySnapshot = useSyncExternalStore(
    primaryChat?.store.subscribe ?? NEVER_SUBSCRIBE,
    () => primaryChat?.store.getSnapshot() ?? null,
  );
  const primaryFiles = useMemo(() => pendingFiles(primarySessionId), [primarySessionId]);
  const primaryPendingAttachments = useSyncExternalStore(
    primaryFiles.subscribe,
    primaryFiles.getSnapshot,
  );
  const primaryDriver =
    primarySession === undefined
      ? undefined
      : drivers.find((candidate) => candidate.kind === primarySession.kind);
  const primaryWorking = isSessionWorking(primarySnapshot, primarySession);
  const goToPrimaryChat = useCallback(() => {
    if (primarySessionId === undefined) return;
    const targetId = `session:${primarySessionId}`;
    change((current) => {
      const targetTab = current.tabs.find((tab) => tabId(tab) === targetId);
      if (targetTab === undefined) return current;
      const expanded =
        current.expanded !== null && current.expanded !== targetTab.group ? null : current.expanded;
      return {
        ...current,
        active: { ...current.active, [targetTab.group]: targetId },
        focused: targetTab.group,
        expanded,
      };
    });
    focusSessionComposer(primarySessionId);
  }, [change, focusSessionComposer, primarySessionId]);

  const sendPrimaryFeedback = useCallback(async () => {
    if (
      primarySessionId === undefined ||
      primarySession === undefined ||
      sendingFeedbackRef.current
    ) {
      return;
    }
    const currentComments = reviewCommentsStore.get(primarySessionId);
    if (currentComments.length === 0) return;
    const liveSnapshot = primaryChat?.store.getSnapshot() ?? null;
    const isWorking = isSessionWorking(liveSnapshot, primarySession);
    if (isWorking && primaryDriver?.followUp === false) return;
    const liveAttachments = primaryFiles.getSnapshot();
    if (
      liveAttachments.some((entry) => entry.status !== "ready" || entry.attachment === undefined) ||
      (liveAttachments.length > 0 && primaryDriver?.attachments === false)
    ) {
      return;
    }
    const attachmentIds = liveAttachments.flatMap((entry) =>
      entry.attachment === undefined ? [] : [entry.attachment.id],
    );
    const submitted = chatDrafts.getCurrent(primarySessionId);
    const baseWireText = inlineAttachmentsEnabled
      ? rewriteAttachmentContextIdsForSend(submitted.trim(), liveAttachments)
      : submitted.trim();
    const prepared = prepareReviewCommentsPayload(
      primarySessionId,
      baseWireText,
      currentComments,
      reviewCommentsEnabled,
    );
    const mode = isWorking ? "follow-up" : "prompt";
    const stagedTarget =
      stagedSwitches.get(primarySessionId)?.target ?? liveSnapshot?.state.stagedSwitch ?? null;
    sendingFeedbackRef.current = true;
    setSendingFeedback(true);
    try {
      if (stagedTarget !== null) {
        await client.connection.api.chat.switchProvider({
          sessionId: primarySessionId,
          target: stagedTarget,
          text: prepared.text,
          mode,
          ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
          ...(prepared.reviewComments === undefined || prepared.reviewComments.length === 0
            ? {}
            : { reviewComments: prepared.reviewComments }),
        });
        setStagedSwitch(primarySessionId, null);
        primaryChat?.refresh();
      } else {
        await client.connection.api.chat.send({
          sessionId: primarySessionId,
          text: prepared.text,
          mode,
          ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
          ...(prepared.reviewComments === undefined || prepared.reviewComments.length === 0
            ? {}
            : { reviewComments: prepared.reviewComments }),
        });
      }
      prepared.clearSent();
      if (liveAttachments.length > 0) {
        const sentLocalIds = new Set(liveAttachments.map((entry) => entry.localId));
        for (const entry of liveAttachments) {
          if (entry.previewUrl !== undefined) URL.revokeObjectURL(entry.previewUrl);
        }
        primaryFiles.change((entries) =>
          entries.filter((entry) => !sentLocalIds.has(entry.localId)),
        );
      }
      chatDrafts.change(
        primarySessionId,
        (current) => draftLeftAfterSend(current, submitted) ?? current,
      );
    } catch (error) {
      toast.add({
        title: "Could not send feedback",
        description: describeError(error),
        type: "error",
        priority: "high",
      });
    } finally {
      sendingFeedbackRef.current = false;
      setSendingFeedback(false);
    }
  }, [
    chatDrafts,
    client.connection.api.chat,
    inlineAttachmentsEnabled,
    primaryChat,
    primaryDriver?.attachments,
    primaryDriver?.followUp,
    primaryFiles,
    primarySession,
    primarySessionId,
    reviewCommentsEnabled,
    setStagedSwitch,
    stagedSwitches,
  ]);

  const primaryFeedback = useMemo<ReviewFeedbackBarProps | undefined>(() => {
    if (primaryReviewComments.length === 0) return undefined;
    const sendBlocked =
      primarySession?.state === "running" ? (primarySnapshot?.state.sendBlocked ?? null) : null;
    const hasUploadingAttachment = primaryPendingAttachments.some(
      (entry) => entry.status === "pending",
    );
    const hasFailedAttachment = primaryPendingAttachments.some(
      (entry) => entry.status === "failed",
    );
    const attachmentsUnsupported =
      primaryPendingAttachments.length > 0 && primaryDriver?.attachments === false;
    let canSend = true;
    let sendDisabledReason: string | undefined;
    if (!connected) {
      canSend = false;
      sendDisabledReason = "Disconnected from server";
    } else if (primarySession === undefined) {
      canSend = false;
      sendDisabledReason = "No chat session in this task";
    } else if (primarySession.state === "unresumable") {
      canSend = false;
      sendDisabledReason = "Chat session cannot accept input";
    } else if (primarySession.pendingFirstTurn != null) {
      canSend = false;
      sendDisabledReason = "Retry the failed first message in chat";
    } else if (sendBlocked !== null) {
      canSend = false;
      sendDisabledReason = sendBlocked.message;
    } else if (primaryWorking && primaryDriver?.followUp === false) {
      canSend = false;
      sendDisabledReason = "Wait for the current turn to finish";
    } else if (attachmentsUnsupported) {
      canSend = false;
      sendDisabledReason = "Attachments are not supported";
    } else if (hasUploadingAttachment) {
      canSend = false;
      sendDisabledReason = "Attachments are still uploading";
    } else if (hasFailedAttachment) {
      canSend = false;
      sendDisabledReason = "Resolve failed attachments in chat before sending";
    }
    return {
      comments: primaryReviewComments,
      canSend,
      sendDisabledReason,
      sending: sendingFeedback,
      onGoToChat: goToPrimaryChat,
      onSendFeedback: sendPrimaryFeedback,
    };
  }, [
    connected,
    goToPrimaryChat,
    primaryDriver?.attachments,
    primaryDriver?.followUp,
    primaryPendingAttachments,
    primaryReviewComments,
    primarySession,
    primarySnapshot?.state.sendBlocked,
    primaryWorking,
    sendPrimaryFeedback,
    sendingFeedback,
  ]);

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
    if (selected?.kind === "changes") {
      if (task === undefined) return null;
      const scope: FileScope = {
        taskId: task.id,
        workspaceRevision: task.workspaceRevision,
      };
      const diffReveal = changesReveal?.taskId === task.id ? changesReveal.value : undefined;
      return (
        <DiffViewer
          key={`${task.id}:changes`}
          client={client}
          task={task}
          openLocation={appearance.openLocation}
          onOpenFile={(path, options) => openFileTab(path, options)}
          onOpenEditor={(path) => void openFileInEditor(scope, path)}
          feedback={primaryFeedback}
          reveal={diffReveal}
          onRevealShown={clearChangesReveal}
          onComparisonSummary={reportDiffSummary}
          reviewComments={diffReviewComments}
          canComment={primarySessionId !== undefined}
          onAddReviewComment={addReviewComment}
          onUpdateReviewComment={editReviewComment}
          onDeleteReviewComment={deleteReviewComment}
          onReconcileDiffComments={reconcileDiffComments}
        />
      );
    }
    if (selected?.kind === "files") {
      if (task === undefined) return null;
      const scope: FileScope = {
        taskId: task.id,
        workspaceRevision: task.workspaceRevision,
      };
      return (
        <FileExplorer
          key={`${task.id}:${task.workspaceRevision}:files`}
          client={client}
          scope={scope}
          openLocation={appearance.openLocation}
          onOpenFile={(path, options) => openFileTab(path, options)}
          onOpenEditor={(path) => void openFileInEditor(scope, path)}
          onCopyPath={copyFilePath}
          onAddToChat={primarySessionId === undefined ? undefined : addFileToChat}
        />
      );
    }
    if (selected?.kind === "file") {
      const path = selected.path ?? "";
      const scope = fileTabScope(selected);
      if (scope === undefined) return null;
      const id = tabId(selected);
      const fileReveal =
        fileReveals !== undefined && fileReveals.taskId === task?.id
          ? fileReveals.byTab.get(id)
          : undefined;
      const fileReviewComments: FileReviewCommentsProps | undefined =
        primarySessionId === undefined
          ? undefined
          : {
              comments: primaryReviewComments.filter(
                (record) => record.path === path && record.source !== "diff",
              ),
              onAdd: addReviewComment,
              onEdit: editReviewComment,
              onDelete: deleteReviewComment,
              onReconcile: (fileText, truncated) =>
                reconcileFileComments(path, fileText, truncated),
            };
      return (
        <FileViewer
          key={`${task?.id ?? ""}:${id}`}
          client={client}
          scope={scope}
          path={path}
          sessionId={selected.sessionId}
          reveal={fileReveal}
          onRevealShown={(revealId) => clearFileReveal(id, revealId)}
          onOpenFile={(targetPath, options) => openFileTab(targetPath, options)}
          onOpenEditor={(targetPath) => void openFileInEditor(scope, targetPath)}
          onClose={() => void tabActions.close(id)}
          feedback={primaryFeedback}
          reviewComments={fileReviewComments}
        />
      );
    }
    if (selected?.kind === "subagent") {
      const parent = sessionById.get(selected.sessionId ?? "");
      if (parent === undefined) return null;
      const subagentId = selected.subagentId ?? "";
      return (
        <SubagentChatTab
          key={tabId(selected)}
          client={client}
          session={parent}
          subagentId={subagentId}
          label={sourceLabel(parent)}
          files={chatFiles(parent)}
          autoFocus={autoFocusIn(group)}
          reveal={
            revealForTask?.sessionId === parent.id && revealForTask.subagentId === subagentId
              ? revealForTask
              : undefined
          }
          onTitle={(title) => {
            if (task === undefined) return;
            const owner = { id: task.id, primarySessionId: task.primarySessionId };
            changeFor(owner, (current) => retitleTab(current, tabId(selected), title));
          }}
        />
      );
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
      onStageSwitch={stageSessionSwitch}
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
      task={task}
      onOpenFile={openFileTab}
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
    headerActions:
      task === undefined ? null : (
        <>
          <IconButton
            size="chrome"
            label="Open files"
            icon="files"
            shortcut={openFilesShortcut}
            onClick={(event) => openFilesTab({ alternate: isModKey(event) })}
          />
          <IconButton
            size="chrome"
            label="Open diff"
            icon="diff"
            shortcut={openChangesShortcut}
            onClick={(event) => openChangesTab({ alternate: isModKey(event) })}
          />
        </>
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

function branchRefusal(error: unknown) {
  if (
    typeof error !== "object" ||
    error === null ||
    !("defined" in error) ||
    error.defined !== true
  )
    return undefined;
  return "code" in error && typeof error.code === "string" ? error.code : undefined;
}
