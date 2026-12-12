import { describeError } from "@corral/client/rpc-errors";
import { createChatAttachmentClient } from "@corral/client/chat-attachments";
import { nextSnoozeWake, snoozeWokeAt } from "@corral/client/snooze";
import { activeAfterClose } from "@corral/client/terminal-selection";
import { taskSettingsFor } from "@corral/protocol/config";
import type { CreateTaskInput, Task } from "@corral/protocol/rpc";
import { workspaceMissingPath } from "@corral/protocol/workspace";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useDeadline } from "../../common/hooks/use-deadline.ts";
import { useNow } from "../../common/hooks/use-now.ts";
import { firstFocusable, toast, type VisualDraftRow } from "../../common/ui/index.ts";
import type { ChatSearchResult } from "@corral/protocol/rpc";
import { ConnectionRecoveryDialog, useConnection, useCorralClient } from "../connection/index.ts";
import { bindingOf, ConfigProblemsDialog, useConfig } from "../keymap/index.ts";
import { AddProjectDialog, ProjectChoiceDialog } from "../projects/index.ts";
import { defaultLaunch, describeLaunchError } from "../sessions/index.ts";
import { useAppearance } from "../settings/index.ts";
import {
  draftSurface,
  RemoveTaskDialog,
  SnoozeDialog,
  TaskComposer,
  TaskSourceDialog,
  TerminalTaskComposer,
  workspaceGoneNotice,
  type TaskComposerDraft,
} from "../tasks/index.ts";
import {
  ImportSessionDialog,
  RenameDialog,
  SearchDialog,
  type RenameTarget,
} from "../workspace/index.ts";
import {
  draftForProject,
  draftHasContent,
  newTaskDraft,
  remainingDiscardedDraft,
  updateDraftComposer,
  type TaskDraft,
} from "./task-drafts.ts";
import { DRAFT_STORAGE_NOTICE, useTaskDrafts } from "./use-task-drafts.ts";
import { useTaskWorkspace } from "./task-workspace.tsx";

import {
  TaskMain,
  VisualShellView,
  type VisualRowFocus,
  type VisualTaskActions,
} from "./visual-view.tsx";
import {
  buildSettledRows,
  buildSnoozedRows,
  buildTaskRows,
  primaryTaskStatus,
  projectInitial,
} from "./visual-status.ts";

/** The open removal and its preflight answer. */
interface RemoveState {
  task: Task;
  workspaceMissing: boolean;
}

const DISCARD_TOAST_ID = "draft-discard";

function reportFailure(message: string) {
  toast.add({ title: message, type: "error", priority: "high" });
}

/** The first user-entered field, which is what a draft row shows under its project. */
function draftPreview(draft: TaskDraft): string {
  const { prompt, title, branchName, worktreeDirectory } = draft.composer;
  return (
    prompt.trim().split("\n", 1)[0]?.trim() ||
    title?.trim() ||
    branchName?.trim() ||
    worktreeDirectory?.trim() ||
    ""
  );
}

/** The failure map without one draft's entry; the same map when it had none. */
function withoutError(errors: ReadonlyMap<number, string>, key: number) {
  if (!errors.has(key)) return errors;
  const next = new Map(errors);
  next.delete(key);
  return next;
}

/**
 * The live shell: independent read-only stores, the production task composer, and one keymap
 * listener for the prefix and the three direct creation commands. Opening a draft writes nothing;
 * only Send calls `tasks.create`.
 */
export function VisualWorkspace({
  selectedTaskId,
  onSelectTask,
  onOpenSettings,
  active = true,
}: {
  selectedTaskId: string | null | undefined;
  /** `null` is the explicit `No task selected.` state, not the fallback to the first row. */
  onSelectTask: (id: string | null) => void;
  onOpenSettings: () => void;
  /** False while Settings or the board covers the shell, so neither route's keys are stolen. */
  active?: boolean;
}) {
  const client = useCorralClient();
  const connection = useConnection();
  const {
    config,
    keymap,
    profiles,
    loaded: configLoaded,
    problems: configProblems,
    agents: agentAvailability,
  } = useConfig();
  const { appearance } = useAppearance();
  // Labels tick every 30 s; a wake also lands exactly, so a snoozed row returns on time.
  const [passedWake, setPassedWake] = useState(0);
  const now = Math.max(useNow(30_000), passedWake);
  const [importingSession, setImportingSession] = useState(false);
  const [importSupported, setImportSupported] = useState(false);
  const [importOpener, setImportOpener] = useState<HTMLElement | null>(null);
  useEffect(() => {
    let cancelled = false;
    void client.connection.api.server
      .info()
      .then((info) => {
        if (!cancelled) setImportSupported(info.features.includes("sessions.import.v1"));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client]);
  const projects = useSyncExternalStore(client.projects.subscribe, client.projects.getSnapshot);
  const tasks = useSyncExternalStore(client.tasks.subscribe, client.tasks.getSnapshot);
  const sessions = useSyncExternalStore(client.sessions.subscribe, client.sessions.getSnapshot);
  const terminals = useSyncExternalStore(client.terminals.subscribe, client.terminals.getSnapshot);
  const chatCapabilities = useSyncExternalStore(
    client.chatCapabilities.subscribe,
    client.chatCapabilities.getSnapshot,
  );
  const [serverFeatures, setServerFeatures] = useState<readonly string[]>();
  useEffect(() => {
    let cancelled = false;
    if (connection.status === "connected") {
      client.connection.api.server.info().then(
        (info) => {
          if (!cancelled) setServerFeatures(info.features);
        },
        () => undefined,
      );
    }
    return () => {
      cancelled = true;
    };
  }, [client, connection.status]);
  const attachmentsSupported = serverFeatures?.includes("tasks.attachments.v1") ?? false;
  const attachmentClient = useMemo(
    () => createChatAttachmentClient(client.server),
    [client.server],
  );
  const projectsFailure = useSyncExternalStore(
    client.projects.failure.subscribe,
    client.projects.failure.getSnapshot,
  );
  const tasksFailure = useSyncExternalStore(
    client.tasks.failure.subscribe,
    client.tasks.failure.getSnapshot,
  );
  const sessionFailure = useSyncExternalStore(
    client.sessions.failure.subscribe,
    client.sessions.failure.getSnapshot,
  );
  const [addingProject, setAddingProject] = useState(false);
  const [projectChoice, setProjectChoice] = useState(false);
  const [searching, setSearching] = useState(false);
  const [chatReveal, setChatReveal] = useState<
    | {
        taskId: string;
        sessionId: string;
        subagentId: string | null;
        itemId: string;
        seq: number;
        nonce: number;
      }
    | undefined
  >();
  // Whether the open project choice ended in a draft. The picker is replaced by the composer in one
  // commit, so the dialog's final-focus callback reads this ref instead of the render it closed in.
  const pickedProject = useRef(false);
  const { drafts, draftsRef, change: changeDrafts, storageFailed } = useTaskDrafts();
  const [activeDraftId, setActiveDraftIdState] = useState<string>();
  const activeDraftIdRef = useRef<string | undefined>(activeDraftId);
  // The ref carries the open draft before React commits, so a create's completion knows whether
  // its draft is still the one on screen.
  const setActiveDraftId = useCallback(
    (id: string | undefined) => {
      activeDraftIdRef.current = id;
      setActiveDraftIdState(id);
    },
    [setActiveDraftIdState],
  );
  const activeDraft = drafts.find((entry) => entry.id === activeDraftId);
  const activeDraftProject =
    activeDraft === undefined || activeDraft.composer.projectId === null
      ? undefined
      : projects.projects.find((project) => project.id === activeDraft.composer.projectId);
  const activeDraftSettings =
    activeDraftProject === undefined
      ? config.tasks
      : taskSettingsFor(config, activeDraftProject.path);
  const draftView =
    activeDraft === undefined
      ? undefined
      : draftSurface(activeDraft.composer, activeDraftSettings.view.value);
  const [focusRequest, setFocusRequest] = useState(0);
  const [composerModal, setComposerModal] = useState(false);
  // Creates in flight, by draft incarnation. A draft's busy state is its own: a create from a
  // closed draft must not keep the next one from submitting.
  const [creatingKeys, setCreatingKeys] = useState<readonly number[]>([]);
  // The same list before the commit, so a discard that arrives in the click that started the
  // create still sees the draft as busy and refuses to remove it.
  const creatingKeysRef = useRef<readonly number[]>([]);
  const setCreating = useCallback((key: number, pending: boolean) => {
    const next = pending
      ? [...creatingKeysRef.current.filter((entry) => entry !== key), key]
      : creatingKeysRef.current.filter((entry) => entry !== key);
    creatingKeysRef.current = next;
    setCreatingKeys(next);
  }, []);
  const [createErrors, setCreateErrors] = useState<ReadonlyMap<number, string>>(() => new Map());
  const creating = activeDraft !== undefined && creatingKeys.includes(activeDraft.key);
  const createError = activeDraft === undefined ? undefined : createErrors.get(activeDraft.key);
  const [rename, setRename] = useState<RenameTarget>();
  const [remove, setRemove] = useState<RemoveState>();
  const [snooze, setSnooze] = useState<Task>();
  const [source, setSource] = useState<Task>();
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [configProblemsOpen, setConfigProblemsOpen] = useState(false);
  const discardUndo = useRef<
    | {
        draft: TaskDraft;
        /** The discarded draft was the open composer, so Undo may reopen it. */
        wasActive: boolean;
        /** The task the shell had selected when the draft left. */
        selectedRowId: string | undefined;
        /** The selection count at that moment, so reselecting the same row still counts. */
        selectionEpoch: number;
      }
    | undefined
  >(undefined);
  const clearDiscardUndo = useCallback(() => {
    if (discardUndo.current === undefined) return;
    discardUndo.current = undefined;
    toast.close(DISCARD_TOAST_ID);
  }, []);
  useEffect(() => clearDiscardUndo, [clearDiscardUndo]);
  const listFocus = useRef<VisualRowFocus | null>(null);
  // Overlay openers are read at invocation: a status notice can disappear while its dialog is open.
  const connectionOpener = useRef<HTMLElement | null>(null);
  const configOpener = useRef<HTMLElement | null>(null);
  // A search choice hands the keyboard to the new pane; a cancel returns to the shell.
  const searchChosen = useRef(false);

  const removeRead = useRef<AbortController | undefined>(undefined);
  const removeSucceeded = useRef(false);
  const removeCurrent = useRef<string | undefined>(undefined);
  const removeNext = useRef<string | undefined>(undefined);
  const browse = useCallback(
    (path: string, signal: AbortSignal) =>
      client.connection.api.projects.directories({ path }, { signal }),
    [client],
  );

  const rows = useMemo(
    () => buildTaskRows(projects.projects, tasks.tasks, sessions.sessions, now),
    [now, projects.projects, sessions.sessions, tasks.tasks],
  );
  const projectRecency = useMemo(() => {
    const newest = new Map<string | null, number>();
    for (const { projectId, createdAt } of tasks.tasks) {
      const previous = newest.get(projectId);
      if (previous === undefined || createdAt > previous) newest.set(projectId, createdAt);
    }
    return newest;
  }, [tasks.tasks]);
  const snoozedRows = useMemo(
    () => buildSnoozedRows(projects.projects, tasks.tasks, sessions.sessions, now),
    [now, projects.projects, sessions.sessions, tasks.tasks],
  );
  const settledRows = useMemo(
    () => buildSettledRows(projects.projects, tasks.tasks, sessions.sessions, now),
    [now, projects.projects, sessions.sessions, tasks.tasks],
  );
  // The wake the shell re-reads the list at: the soonest future one across every task.
  const wakeAt = useMemo(() => nextSnoozeWake(tasks.tasks, now), [now, tasks.tasks]);
  useDeadline(wakeAt, setPassedWake);
  // The shelf is part of the one list: a settled task stays selectable, and its working area keeps
  // its tabs and its running sessions, because settling is metadata only.
  const listedRows = useMemo(
    () => [...rows, ...snoozedRows, ...settledRows],
    [rows, snoozedRows, settledRows],
  );
  const selectedRow =
    selectedTaskId === null
      ? undefined
      : (listedRows.find((row) => row.id === selectedTaskId) ?? rows[0]);
  // The current selection at the moment a discard finishes, so Undo can tell whether the user
  // has chosen something else since.
  const selectedRowIdRef = useRef<string | undefined>(selectedRow?.id);
  useEffect(() => {
    selectedRowIdRef.current = selectedRow?.id;
  }, [selectedRow?.id]);
  // Selecting the row that was already current is still a user choice: the id alone cannot tell
  // it from the selection a discard left behind, so the count can.
  const selectionEpoch = useRef(0);
  const currentProjectId =
    selectedRow === undefined
      ? null
      : (tasks.tasks.find((task) => task.id === selectedRow.id)?.projectId ?? null);
  const failure = projectsFailure ?? tasksFailure ?? sessionFailure;
  const binding = bindingOf(keymap, "toggle-sidebar");
  const newTaskBinding = bindingOf(keymap, "new-task");
  const settingsBinding = bindingOf(keymap, "settings");
  const renameBinding = bindingOf(keymap, "rename-task");
  const removeBinding = bindingOf(keymap, "remove-task");
  const addProjectBinding = bindingOf(keymap, "add-project");
  const findTaskBinding = bindingOf(keymap, "find-task");
  const importSessionBinding = bindingOf(keymap, "import-session");
  const focusSidebarBinding = bindingOf(keymap, "focus-sidebar");
  const nextAreaBinding = bindingOf(keymap, "focus-next-area");
  const previousAreaBinding = bindingOf(keymap, "focus-previous-area");
  const settleBinding = bindingOf(keymap, "settle-task");
  const paletteBinding = bindingOf(keymap, "command-palette");
  const prefix = keymap.prefix;
  const shortcut = useMemo(
    () => (binding === null ? undefined : { prefix, binding }),
    [binding, prefix],
  );
  const newTaskShortcut = useMemo(
    () => (newTaskBinding === null ? undefined : { prefix, binding: newTaskBinding }),
    [newTaskBinding, prefix],
  );
  const findTaskShortcut = useMemo(
    () => (findTaskBinding === null ? undefined : { prefix, binding: findTaskBinding }),
    [findTaskBinding, prefix],
  );
  const importSessionShortcut = useMemo(
    () => (importSessionBinding === null ? undefined : { prefix, binding: importSessionBinding }),
    [importSessionBinding, prefix],
  );
  const settingsShortcut = useMemo(
    () => (settingsBinding === null ? undefined : { prefix, binding: settingsBinding }),
    [prefix, settingsBinding],
  );
  const renameShortcut = useMemo(
    () => (renameBinding === null ? undefined : { prefix, binding: renameBinding }),
    [prefix, renameBinding],
  );
  const removeShortcut = useMemo(
    () => (removeBinding === null ? undefined : { prefix, binding: removeBinding }),
    [prefix, removeBinding],
  );
  const focusSidebarShortcut = useMemo(
    () => (focusSidebarBinding === null ? undefined : { prefix, binding: focusSidebarBinding }),
    [focusSidebarBinding, prefix],
  );
  const nextAreaShortcut = useMemo(
    () => (nextAreaBinding === null ? undefined : { prefix, binding: nextAreaBinding }),
    [nextAreaBinding, prefix],
  );
  const previousAreaShortcut = useMemo(
    () => (previousAreaBinding === null ? undefined : { prefix, binding: previousAreaBinding }),
    [previousAreaBinding, prefix],
  );
  const settleShortcut = useMemo(
    () => (settleBinding === null ? undefined : { prefix, binding: settleBinding }),
    [prefix, settleBinding],
  );
  const paletteShortcut = useMemo(
    () => (paletteBinding === null ? undefined : { prefix, binding: paletteBinding }),
    [paletteBinding, prefix],
  );

  const findTask = useCallback(
    (id: string) => tasks.tasks.find((task) => task.id === id),
    [tasks.tasks],
  );

  const taskActions = useMemo<VisualTaskActions>(
    () => ({
      onRename: (id) => {
        const task = findTask(id);
        if (task === undefined) return;
        setRename({ type: "task", id, name: task.title, value: task.title });
      },
      onRemove: (id) => {
        const task = findTask(id);
        if (task === undefined) return;
        removeSucceeded.current = false;
        setRemove({ task, workspaceMissing: false });
        if (!task.ownsWorktree) return;
        // `tasks.remove` returns nothing, so the question is answered before it is asked: the
        // `changes.files` read tells whether the directory is already gone.
        const controller = new AbortController();
        removeRead.current = controller;
        void client.connection.api.changes
          .files({ id })
          .then((snapshot) => {
            if (controller.signal.aborted) return;
            const workspaceMissing = workspaceMissingPath(snapshot.error ?? "") !== undefined;
            setRemove((open) => (open?.task.id === id ? { ...open, workspaceMissing } : open));
          })
          .catch(() => undefined);
      },
      onViewSource: (id) => {
        const task = findTask(id);
        if (task?.source !== undefined) setSource(task);
      },
      onToggleSettle: async (id) => {
        const task = findTask(id);
        if (task === undefined) return false;
        const state = task.state === "active" ? "settled" : "active";
        // Settling changes only the shelf state; running sessions keep running.
        try {
          const updated = await client.connection.api.tasks.setState({ id, state });
          // The server answers early without notifying when it already had this state, so compare
          // against what this client saw: only a real change moves the row.
          return updated.state === state && task.state !== state;
        } catch (error) {
          reportFailure(describeError(error));
          return false;
        }
      },
      onSnooze: async (id, snoozedUntil) => {
        const task = findTask(id);
        if (task === undefined) return { accepted: false };
        try {
          const updated = await client.connection.api.tasks.snooze({ id, snoozedUntil });
          // A snooze replaces the wake time, so the row moves only when the answer names this one.
          return { accepted: updated.snoozedUntil === snoozedUntil };
        } catch (error) {
          return { accepted: false, message: describeError(error) };
        }
      },
      onUnsnooze: async (id) => {
        try {
          const updated = await client.connection.api.tasks.unsnooze({ id });
          return updated.snoozedUntil === null;
        } catch (error) {
          reportFailure(describeError(error));
          return false;
        }
      },
      onSnoozeCustom: (id) => {
        const task = findTask(id);
        if (task !== undefined) setSnooze(task);
      },
      onAcknowledgeWoke: (id) => {
        // The stamp is the acknowledgement; a refused write leaves the notice for the next click.
        void client.connection.api.tasks.markSeen({ id }).catch((error: unknown) => {
          reportFailure(describeError(error));
        });
      },
    }),
    [client, findTask],
  );

  const saveRename = useCallback(
    (target: RenameTarget, name: string | null) => {
      if (target.type !== "task" || name === null) return;
      void client.connection.api.tasks
        .rename({ id: target.id, title: name })
        .catch((error: unknown) => reportFailure(describeError(error)));
    },
    [client],
  );

  const closeRemove = useCallback(() => {
    removeRead.current?.abort();
    setRemove(undefined);
  }, []);

  const removeTask = useCallback(
    async (task: Task, force: boolean) => {
      // Read once more at confirm time: a read that failed must not become a silent prune.
      let workspaceMissing = false;
      if (task.ownsWorktree) {
        const snapshot = await client.connection.api.changes.files({ id: task.id });
        workspaceMissing = workspaceMissingPath(snapshot.error ?? "") !== undefined;
      }
      // Rows re-sort while the dialog is open, so the neighbour is read from the list of this
      // moment, not from the one that opened the menu.
      const currentId = selectedRow?.id;
      const nextId = activeAfterClose(
        listedRows.map((row) => row.id),
        task.id,
      );
      removeCurrent.current = currentId;
      removeNext.current = nextId;
      await client.connection.api.tasks.remove({
        id: task.id,
        workspaceRevision: task.workspaceRevision,
        force,
      });
      removeSucceeded.current = true;
      if (currentId === task.id && nextId !== undefined) onSelectTask(nextId);
      if (workspaceMissing) {
        toast.add({ title: workspaceGoneNotice });
      }
    },
    [client, listedRows, onSelectTask, selectedRow],
  );

  const addProjectShortcut = useMemo(
    () => (addProjectBinding === null ? undefined : { prefix, binding: addProjectBinding }),
    [addProjectBinding, prefix],
  );

  /**
   * Escape and a task selection take the working area back; the drafts stay where they are and
   * the next New task for the same project returns to one.
   */
  const hideDraft = useCallback(() => setActiveDraftId(undefined), [setActiveDraftId]);
  /**
   * Escape closes the composer but keeps the draft. The working area behind it is the previous
   * selection, so the keyboard goes to that task's tab, or the sidebar when no task is selected.
   */
  const closeDraft = useCallback(() => {
    hideDraft();
    requestAnimationFrame(() => listFocus.current?.fallbackElement()?.focus());
  }, [hideDraft]);

  const updateDraft = useCallback(
    (next: TaskComposerDraft) => {
      const id = activeDraftIdRef.current;
      if (id === undefined) return;
      const previous = draftsRef.current.find((entry) => entry.id === id);
      // A project switch asks the new project's effective view again; keeping the previous
      // project's surface would apply its inherited default to this one. A chat draft with text
      // still resolves to chat, so the switch cannot hide what was typed.
      const moved =
        previous !== undefined && previous.composer.projectId !== next.projectId
          ? { ...next, surface: undefined }
          : next;
      const update = updateDraftComposer(draftsRef.current, id, moved);
      // A project has one draft, and the one that already has text is the one you get: the
      // composer opens it instead of moving this draft onto it.
      if (update.openId !== undefined) {
        setActiveDraftId(update.openId);
        setFocusRequest((request) => request + 1);
        return;
      }
      changeDrafts(() => update.drafts);
    },
    [changeDrafts, draftsRef, setActiveDraftId, setFocusRequest],
  );

  const openDraft = useCallback(
    (projectId: string | null) => {
      const project =
        projectId === null
          ? undefined
          : projects.projects.find((candidate) => candidate.id === projectId);
      const settings = project === undefined ? config.tasks : taskSettingsFor(config, project.path);
      // Before the server's config arrives, the defaults may not name the real agent; leave the
      // draft unpinned so it follows the loaded config instead of freezing the placeholder.
      const opening = configLoaded ? defaultLaunch(settings, profiles, config.agents) : undefined;
      // One draft per project, reused (T3): an existing draft comes back with its text and picks.
      const existing = draftForProject(draftsRef.current, projectId);
      // New task for another project is another draft the user chose; reopening the discarded
      // composer through Undo would steal it. The same project's fresh empty composer is the
      // placeholder the restored draft replaces.
      if (discardUndo.current?.draft.composer.projectId !== projectId) selectionEpoch.current += 1;
      pickedProject.current = true;
      setProjectChoice(false);
      if (existing === undefined) {
        // Pin the launch the draft opened with. A later config edit then shows an invalidation
        // instead of silently swapping the runtime under the same prompt. The creation surface is
        // pinned too once the config is known; before that it follows the effective view.
        const opened = newTaskDraft(
          projectId,
          opening,
          configLoaded ? settings.view.value : undefined,
        );
        changeDrafts((current) => [...current, opened]);
        setActiveDraftId(opened.id);
      } else {
        setActiveDraftId(existing.id);
      }
      setFocusRequest((request) => request + 1);
    },
    [
      changeDrafts,
      config,
      configLoaded,
      draftsRef,
      profiles,
      projects.projects,
      setActiveDraftId,
      setFocusRequest,
    ],
  );

  const selectDraft = useCallback(
    (id: string) => {
      selectionEpoch.current += 1;
      setActiveDraftId(id);
      setFocusRequest((request) => request + 1);
    },
    [setActiveDraftId, setFocusRequest],
  );

  const focusDraftOrFallback = useCallback((id: string | undefined) => {
    requestAnimationFrame(() => {
      const target = id === undefined ? null : listFocus.current?.draftElement(id);
      if (target !== null && target !== undefined) {
        target.focus();
        return;
      }
      listFocus.current?.fallbackElement()?.focus();
    });
  }, []);

  /**
   * The row menu's explicit destructive action. A discard is undoable, and Escape is not that
   * action: Escape keeps the draft. T3 refuses to restore over newer content.
   */
  const discardDraft = useCallback(
    (id: string) => {
      const current = draftsRef.current;
      const index = current.findIndex((entry) => entry.id === id);
      if (index === -1) return;
      const discarded = current[index]!;
      // A create carries this exact incarnation's fields to the server. Removing the draft before
      // it settles would make the completion either resurrect or misreport it, so its own discard
      // is unavailable; other drafts and navigation keep working.
      if (creatingKeysRef.current.includes(discarded.key)) return;
      const wasActive = activeDraftIdRef.current === id;
      const selectedRowId = selectedRowIdRef.current;
      const epoch = selectionEpoch.current;
      const visible = current.filter(draftHasContent);
      const rowIndex = visible.findIndex((draft) => draft.id === id);
      const focusAfter =
        rowIndex === -1 ? undefined : (visible[rowIndex + 1]?.id ?? visible[rowIndex - 1]?.id);
      changeDrafts((all) => all.filter((entry) => entry.id !== id));
      clearDiscardUndo();
      const undo = { draft: discarded, wasActive, selectedRowId, selectionEpoch: epoch };
      discardUndo.current = undo;
      toast.add({
        id: DISCARD_TOAST_ID,
        title: "Discarded",
        timeout: 0,
        actionProps: {
          children: "Undo",
          onClick: () => {
            if (discardUndo.current !== undo) return;
            clearDiscardUndo();
            const { draft } = undo;
            const replacement = draftForProject(draftsRef.current, draft.composer.projectId);
            // An empty replacement has nothing to lose and is dropped, so the restored draft keeps
            // the one-draft-per-project rule; a replacement with text is newer content.
            if (replacement !== undefined && draftHasContent(replacement)) {
              reportFailure("The draft has new content.");
              return;
            }
            changeDrafts((all) => {
              const rest = all.filter((entry) => entry !== replacement);
              const at = Math.min(index, rest.length);
              return [...rest.slice(0, at), draft, ...rest.slice(at)];
            });
            const activeId = activeDraftIdRef.current;
            // Reopen only the draft that was discarded open, and only while the user has not moved
            // to another task or draft. A fresh empty composer for the same project is not a
            // newer choice: the restored text takes its place.
            if (
              undo.wasActive &&
              selectionEpoch.current === undo.selectionEpoch &&
              selectedRowIdRef.current === undo.selectedRowId &&
              (activeId === undefined || (replacement !== undefined && activeId === replacement.id))
            ) {
              setActiveDraftId(draft.id);
              setFocusRequest((request) => request + 1);
              return;
            }
            // The row comes back in the sidebar; the working area keeps whatever is selected now.
            focusDraftOrFallback(draft.id);
          },
        },
        onClose: () => {
          if (discardUndo.current === undo) discardUndo.current = undefined;
        },
      });
      if (wasActive) setActiveDraftId(undefined);
      // The clicked control leaves with the row, so the keyboard lands on the row that took its
      // place, or the shell's existing fallback when no draft remains.
      focusDraftOrFallback(focusAfter);
    },
    [
      changeDrafts,
      clearDiscardUndo,
      draftsRef,
      focusDraftOrFallback,
      setActiveDraftId,
      setFocusRequest,
    ],
  );

  const chooseProjectFirst = useCallback(() => {
    pickedProject.current = false;
    setProjectChoice(true);
  }, []);

  const setProjectPinned = useCallback(
    (id: string, pinned: boolean) =>
      client.connection.api.projects.setPinned({ id, pinned }).then(() => undefined),
    [client],
  );

  const loadBaseRefs = useCallback(
    (projectId: string, signal: AbortSignal) =>
      client.connection.api.projects.baseRefs({ id: projectId }, { signal }),
    [client],
  );

  const startInCurrentProject = useCallback(() => {
    if (currentProjectId === null) {
      setProjectChoice(true);
      return;
    }
    openDraft(currentProjectId);
  }, [currentProjectId, openDraft]);

  const openImport = useCallback(
    (opener?: HTMLElement | null) => {
      if (projects.projects.length === 0) {
        setAddingProject(true);
        return;
      }
      setImportOpener(
        opener ??
          (document.activeElement instanceof HTMLElement && document.activeElement !== document.body
            ? document.activeElement
            : null),
      );
      setImportingSession(true);
    },
    [projects.projects.length],
  );

  const direct = useMemo(
    () => ({
      bindings: keymap.direct,
      onAction: (action: "new-task" | "new-task-in-project" | "new-task-no-project") => {
        if (action === "new-task") chooseProjectFirst();
        else if (action === "new-task-in-project") startInCurrentProject();
        else openDraft(null);
      },
    }),
    [chooseProjectFirst, keymap.direct, openDraft, startInCurrentProject],
  );

  const selectTask = useCallback(
    (id: string | null) => {
      selectionEpoch.current += 1;
      hideDraft();
      setProjectChoice(false);
      onSelectTask(id);
    },
    [hideDraft, onSelectTask],
  );

  const selectChatHit = useCallback(
    (hit: ChatSearchResult) => {
      setChatReveal({
        taskId: hit.taskId,
        sessionId: hit.sessionId,
        subagentId: hit.subagentId,
        itemId: hit.itemId,
        seq: hit.seq,
        nonce: Date.now(),
      });
      selectTask(hit.taskId);
    },
    [selectTask],
  );

  // One stable function: the dialog debounces on its identity, so a re-render must not restart it.
  const searchMessages = useCallback(
    (query: string) => client.connection.api.chat.search({ query }).then((page) => page.results),
    [client],
  );

  const createTask = useCallback(
    (input: CreateTaskInput) => {
      const submitted = activeDraft;
      if (submitted === undefined) return;
      setCreating(submitted.key, true);
      setCreateErrors((errors) => withoutError(errors, submitted.key));
      void client.connection.api.tasks
        .create(input)
        .then((task) => {
          const undo = discardUndo.current;
          if (undo !== undefined) {
            const remaining = remainingDiscardedDraft(undo.draft, input);
            if (remaining === undefined) clearDiscardUndo();
            else undo.draft = remaining;
          }
          // The same draft id is the same incarnation. A draft discarded and reopened for the
          // project gets a fresh id, so this late completion cannot clear the newer one.
          const current = draftsRef.current.find((entry) => entry.id === submitted.id);
          if (current === undefined) return;
          // Spend only what this payload carried. Edits made while it ran are not equal to the
          // sent fields and stay; a Terminal launch spends no Chat prompt, so that draft remains.
          const spent = remainingDiscardedDraft(current, input);
          // A Terminal launch never sends the Chat prompt, and the Terminal form cannot show it.
          // Keep that draft as Chat even when the launch consumed no other field.
          const remaining =
            spent !== undefined &&
            input.agent?.view === "terminal" &&
            spent.composer.prompt.trim() !== "" &&
            spent.composer.surface !== "chat"
              ? { ...spent, composer: { ...spent.composer, surface: "chat" as const } }
              : spent;
          if (remaining === undefined && discardUndo.current?.draft.id === current.id)
            clearDiscardUndo();
          changeDrafts((all) =>
            remaining === undefined
              ? all.filter((entry) => entry.id !== current.id)
              : remaining === current
                ? all
                : all.map((entry) => (entry.id === current.id ? remaining : entry)),
          );
          // A newer selection or a draft moved to another project keeps the view it chose.
          if (activeDraftIdRef.current !== submitted.id) return;
          if (current.composer.projectId !== input.projectId) return;
          selectTask(task.id);
        })
        .catch((error: unknown) => {
          const message = describeLaunchError(error) ?? describeError(error);
          const current = draftsRef.current.find((entry) => entry.id === submitted.id);
          // A refusal for a draft that is gone or replaced still reaches the shell.
          if (current?.key === submitted.key) {
            setCreateErrors((errors) => new Map(errors).set(submitted.key, message));
            // The submit control can lose focus while it was disabled; hand the keyboard back to
            // the prompt so Escape and retry stay reachable with the failed input.
            if (activeDraftIdRef.current === submitted.id)
              setFocusRequest((request) => request + 1);
          } else {
            reportFailure(message);
          }
        })
        .finally(() => {
          setCreating(submitted.key, false);
        });
    },
    [
      activeDraft,
      changeDrafts,
      clearDiscardUndo,
      client,
      draftsRef,
      selectTask,
      setCreateErrors,
      setCreating,
      setFocusRequest,
    ],
  );

  const selectedTask =
    selectedRow === undefined ? undefined : tasks.tasks.find((task) => task.id === selectedRow.id);
  // The server owns `seenAt`, so opening a task or watching its status change clears the same
  // completion and the same `Woke` notice on every client. One mark per task, status update and
  // wake instant: a refused mark is retried on the next selection or status change.
  const selectedStatus = primaryTaskStatus(
    selectedTask ?? { primarySessionId: null },
    sessions.sessions,
  )?.status;
  // A selected row can wake while it is on screen, so its wake instant is part of the visit too.
  const selectedWokeAt =
    selectedTask === undefined
      ? null
      : snoozeWokeAt(
          selectedTask,
          sessions.sessions.filter((session) => session.taskId === selectedTask.id),
          now,
        );
  const seenRequest = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!active || selectedTask === undefined) return;
    // A look is a visit, not only a completion: the same stamp is what clears a `Woke` notice, so
    // it is written on every selection, when the status changes under it, and when it wakes while
    // selected. `seenAt` itself is not part of the key, or the write would re-trigger this effect.
    const key = [
      selectedTask.id,
      selectedStatus?.updatedAt ?? "none",
      selectedWokeAt ?? "none",
    ].join(":");
    if (seenRequest.current === key) return;
    seenRequest.current = key;
    client.connection.api.tasks.markSeen({ id: selectedTask.id }).catch(() => {
      seenRequest.current = undefined;
    });
  }, [active, client, selectedStatus?.updatedAt, selectedTask, selectedWokeAt]);
  const taskWorkspace = useTaskWorkspace({
    client,
    task: selectedTask,
    sessions: sessions.sessions,
    terminals: terminals.terminals,
    terminalsLoaded: terminals.loaded,
    config,
    keymap,
    profiles,
    drivers: chatCapabilities.drivers,
    capabilitiesReady: chatCapabilities.loaded,
    capabilitiesFailed: chatCapabilities.failed,
    retryCapabilities: client.chatCapabilities.retry,
    position: appearance.tabPosition,
    active,
    onForkedTask: (task) => selectTask(task.id),
    reveal: chatReveal,
  });
  // The sidebar lists only drafts with typed content; the open composer can still be blank, so a
  // blank draft is simply absent from the list rather than a row with nothing to say.
  const draftRows = useMemo<VisualDraftRow[]>(
    () =>
      drafts.filter(draftHasContent).map((entry) => {
        const project =
          entry.composer.projectId === null
            ? undefined
            : projects.projects.find((candidate) => candidate.id === entry.composer.projectId);
        const projectName =
          entry.composer.projectId === null
            ? "No project"
            : (project?.name ?? "Project unavailable");
        return {
          id: entry.id,
          project: projectName,
          projectInitial: projectInitial(projectName),
          preview: draftPreview(entry),
        };
      }),
    [drafts, projects.projects],
  );
  const pendingDraftIds = useMemo(
    () => drafts.filter((entry) => creatingKeys.includes(entry.key)).map((entry) => entry.id),
    [creatingKeys, drafts],
  );

  const draftStorageFailed = storageFailed || taskWorkspace.draftStorageFailed;
  useEffect(() => {
    if (!draftStorageFailed) return undefined;
    const id = toast.add({
      title: DRAFT_STORAGE_NOTICE,
      type: "error",
      priority: "high",
      timeout: 0,
    });
    return () => toast.close(id);
  }, [draftStorageFailed]);

  return (
    <>
      <VisualShellView
        rows={rows}
        snoozedRows={snoozedRows}
        settledRows={settledRows}
        snoozePresets={config.snooze.presets.value}
        snoozeNow={now}
        selectedId={selectedTaskId}
        projectsLoaded={projects.loaded}
        hasProjects={projects.projects.length > 0}
        tasksLoaded={tasks.loaded}
        failure={
          failure === undefined ? undefined : `${failure.label}: ${describeError(failure.error)}`
        }
        shortcut={shortcut}
        newTaskShortcut={newTaskShortcut}
        importSessionShortcut={importSessionShortcut}
        findTaskShortcut={findTaskShortcut}
        settingsShortcut={settingsShortcut}
        renameShortcut={renameShortcut}
        removeShortcut={removeShortcut}
        focusSidebarShortcut={focusSidebarShortcut}
        nextAreaShortcut={nextAreaShortcut}
        previousAreaShortcut={previousAreaShortcut}
        settleShortcut={settleShortcut}
        paletteShortcut={paletteShortcut}
        paletteKeysEnabled={!active}
        taskActionAvailability={taskWorkspace.actionAvailability}
        taskActions={taskActions}
        rowFocus={listFocus}
        addProjectShortcut={addProjectShortcut}
        direct={direct}
        onSelectTask={selectTask}
        onAddProject={() => setAddingProject(true)}
        onNewTask={chooseProjectFirst}
        onImportSession={importSupported ? openImport : undefined}
        onFindTask={() => setSearching(true)}
        onOpenSettings={onOpenSettings}
        drafts={draftRows}
        activeDraftId={activeDraft?.id}
        pendingDraftIds={pendingDraftIds}
        onSelectDraft={selectDraft}
        onDiscardDraft={discardDraft}
        composerOpen={activeDraft !== undefined}
        main={
          activeDraft !== undefined ? (
            <div className="visual-draft-pane">
              {draftView === "terminal" ? (
                <TerminalTaskComposer
                  key={activeDraft.id}
                  projects={projects.projects}
                  projectRecency={projectRecency}
                  config={config}
                  configProblems={configProblems}
                  profiles={profiles}
                  draft={activeDraft.composer}
                  onDraftChange={updateDraft}
                  onCreate={createTask}
                  onCancel={closeDraft}
                  onSetPinned={setProjectPinned}
                  loadBaseRefs={loadBaseRefs}
                  focusRequest={focusRequest}
                  onModalChange={setComposerModal}
                  creating={creating}
                  failure={createError}
                />
              ) : (
                <TaskComposer
                  key={activeDraft.id}
                  draftId={activeDraft.id}
                  attachmentsSupported={attachmentsSupported}
                  uploadAttachment={(draftId, file) => attachmentClient.uploadDraft(draftId, file)}
                  projects={projects.projects}
                  projectRecency={projectRecency}
                  config={config}
                  configProblems={configProblems}
                  profiles={profiles}
                  chatDrivers={chatCapabilities.drivers.map((driver) => driver.kind)}
                  capabilitiesReady={chatCapabilities.loaded}
                  capabilitiesFailed={chatCapabilities.failed}
                  onRetryCapabilities={client.chatCapabilities.retry}
                  agentAvailability={agentAvailability}
                  draft={activeDraft.composer}
                  onDraftChange={updateDraft}
                  onCreate={createTask}
                  onCancel={closeDraft}
                  onSetPinned={setProjectPinned}
                  loadBaseRefs={loadBaseRefs}
                  focusRequest={focusRequest}
                  onModalChange={setComposerModal}
                  creating={creating}
                  failure={createError}
                />
              )}
            </div>
          ) : selectedTask === undefined ? undefined : (
            taskWorkspace.main
          )
        }
        taskHeader={
          activeDraft === undefined && selectedTask !== undefined && selectedRow !== undefined ? (
            <TaskMain row={selectedRow} />
          ) : undefined
        }
        workingNotice={
          activeDraft === undefined && selectedTask !== undefined ? taskWorkspace.notice : undefined
        }
        mainFill={activeDraft !== undefined || selectedTask !== undefined}
        prefixExtra={
          activeDraft === undefined && selectedTask !== undefined ? taskWorkspace.prefix : undefined
        }
        prefixEnabled={
          active &&
          !addingProject &&
          !projectChoice &&
          !searching &&
          !importingSession &&
          !composerModal &&
          !creating &&
          rename === undefined &&
          remove === undefined &&
          source === undefined &&
          snooze === undefined &&
          !connectionOpen &&
          !configProblemsOpen &&
          taskWorkspace.prefixEnabled
        }
        status={{
          connection,
          onOpenConnection: (opener) => {
            connectionOpener.current = opener;
            setConnectionOpen(true);
          },
          onRetryConnection: () => client.recover(),
          onOpenConfigProblems: (opener) => {
            configOpener.current = opener ?? null;
            setConfigProblemsOpen(true);
          },
        }}
      />
      {taskWorkspace.dialogs}
      {searching && (
        <SearchDialog
          rows={listedRows}
          searchMessages={searchMessages}
          onOpen={(id) => {
            searchChosen.current = true;
            selectTask(id);
          }}
          onReveal={(hit) => {
            searchChosen.current = true;
            selectChatHit(hit);
          }}
          // A chosen row's pane owns the keyboard; a cancel returns to the shell's current row
          // or tab, because the search control is not a live target after the dialog closes.
          finalFocus={() =>
            searchChosen.current ? false : (listFocus.current?.fallbackElement() ?? false)
          }
          onClose={() => {
            searchChosen.current = false;
            setSearching(false);
          }}
        />
      )}
      {importingSession && (
        <ImportSessionDialog
          client={client}
          projects={projects.projects}
          projectId={currentProjectId}
          config={config}
          profiles={profiles}
          agents={config.agents}
          agentAvailability={agentAvailability}
          chatDrivers={chatCapabilities.drivers.map((driver) => driver.kind)}
          onAddProject={() => {
            setImportingSession(false);
            setAddingProject(true);
          }}
          onOpenTask={(id) => {
            selectTask(id);
          }}
          onImported={(id) => {
            selectTask(id);
          }}
          opener={importOpener}
          onClose={() => setImportingSession(false)}
        />
      )}
      {addingProject && (
        <AddProjectDialog
          onBrowse={browse}
          onAdd={async (path) => {
            await client.connection.api.projects.add({ path });
          }}
          onClose={() => setAddingProject(false)}
        />
      )}
      {projectChoice && (
        <ProjectChoiceDialog
          projects={projects.projects}
          projectRecency={projectRecency}
          onChoose={openDraft}
          onSetPinned={setProjectPinned}
          // A chosen project hands the keyboard to the prompt, which the composer focuses on mount;
          // `false` tells the dialog not to restore its opener on top of it. A cancelled picker
          // keeps the dialog's default (`null`), which returns to the New task button.
          finalFocus={() => (pickedProject.current ? false : null)}
          onClose={() => setProjectChoice(false)}
        />
      )}
      {rename !== undefined && (
        <RenameDialog
          target={rename}
          onSave={(name) => saveRename(rename, name)}
          onClose={() => setRename(undefined)}
        />
      )}
      {remove !== undefined && (
        <RemoveTaskDialog
          task={remove.task}
          workspaceMissing={remove.workspaceMissing}
          loadLiveBranch={
            remove.task.ownsWorktree
              ? () =>
                  client.connection.api.changes
                    .finish({ id: remove.task.id })
                    .then((finish) => finish.branch)
              : undefined
          }
          finalFocus={() => {
            const fallback = listFocus.current?.fallbackElement();
            if (!removeSucceeded.current)
              return firstFocusable(listFocus.current?.rowElement(remove.task.id), fallback);
            // A removal that was not current must not move the keyboard off the current row.
            const id =
              removeCurrent.current === remove.task.id ? removeNext.current : removeCurrent.current;
            return firstFocusable(
              id === undefined ? null : listFocus.current?.rowElement(id),
              fallback,
            );
          }}
          onRemove={(force) => removeTask(remove.task, force)}
          onClose={closeRemove}
        />
      )}
      {source !== undefined && source.source !== undefined && (
        <TaskSourceDialog
          source={source.source}
          taskTitle={source.title}
          finalFocus={() =>
            firstFocusable(
              listFocus.current?.rowElement(source.id),
              listFocus.current?.fallbackElement(),
            ) ?? false
          }
          onClose={() => setSource(undefined)}
        />
      )}
      {snooze !== undefined && (
        <SnoozeDialog
          taskTitle={snooze.title}
          finalFocus={() =>
            firstFocusable(
              listFocus.current?.rowElement(snooze.id),
              listFocus.current?.fallbackElement(),
            ) ?? false
          }
          onSnooze={async (snoozedUntil) => {
            // Through the shell handle, not the action: the dialog gets the same selection handoff
            // as the row menu, and the answer's sentence for a refusal.
            const outcome = await listFocus.current?.snooze(snooze.id, snoozedUntil);
            if (outcome?.accepted === true) return null;
            return outcome?.message ?? "The snooze was not recorded.";
          }}
          onClose={() => setSnooze(undefined)}
        />
      )}
      {connectionOpen && (
        <ConnectionRecoveryDialog
          finalFocus={() =>
            firstFocusable(connectionOpener.current, listFocus.current?.fallbackElement()) ?? false
          }
          onClose={() => setConnectionOpen(false)}
        />
      )}
      {configProblemsOpen && (
        <ConfigProblemsDialog
          finalFocus={() =>
            firstFocusable(configOpener.current, listFocus.current?.fallbackElement()) ?? false
          }
          onClose={() => setConfigProblemsOpen(false)}
        />
      )}
    </>
  );
}
