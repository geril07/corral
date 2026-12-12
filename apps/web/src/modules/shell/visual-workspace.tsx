import { describeError } from "@corral/client/rpc-errors";
import { createChatAttachmentClient } from "@corral/client/chat-attachments";
import { nextSnoozeWake, snoozeWokeAt } from "@corral/client/snooze";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useDeadline } from "../../common/hooks/use-deadline.ts";
import { useNow } from "../../common/hooks/use-now.ts";
import { toast } from "../../common/ui/index.ts";
import type { ChatSearchResult } from "@corral/protocol/rpc";
import { useConnection, useCorralClient } from "../connection/index.ts";
import { bindingOf, useConfig } from "../keymap/index.ts";
import { useAppearance } from "../settings/index.ts";
import { TaskComposer, TerminalTaskComposer } from "../tasks/index.ts";
import { DRAFT_STORAGE_NOTICE } from "./use-task-drafts.ts";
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
} from "./visual-status.ts";
import { reportFailure } from "./report-failure.ts";
import { ShellDialogs, type ShellDialog } from "./shell-dialogs.tsx";
import { useShellDrafts } from "./use-shell-drafts.ts";

/** The element a dialog returns the keyboard to, or none when focus sits on the document. */
function currentOpener(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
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
    problems: configProblems,
    agents: agentAvailability,
  } = useConfig();
  const { appearance } = useAppearance();
  // Labels tick every 30 s; a wake also lands exactly, so a snoozed row returns on time.
  const [passedWake, setPassedWake] = useState(0);
  const now = Math.max(useNow(30_000), passedWake);
  // The New task trigger outlives its picker, so a dialog opened from that picker hands the
  // keyboard back here instead of to a control the picker unmounted.
  const newTaskOpener = useRef<HTMLElement | null>(null);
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
  // Read from the connection-gated features: asking before the socket opens rejects, and a
  // capability read once at mount would leave a supported host looking unsupported.
  const importSupported = serverFeatures?.includes("sessions.import.v1") ?? false;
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
  const [dialog, setDialog] = useState<ShellDialog | null>(null);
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
  const listFocus = useRef<VisualRowFocus | null>(null);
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
  const {
    activeDraft,
    draftView,
    focusRequest,
    composerModal,
    setComposerModal,
    creating,
    createError,
    storageFailed,
    closeDraft,
    updateDraft,
    openDraft,
    selectDraft,
    discardDraft,
    selectTask,
    createTask,
    draftRows,
    pendingDraftIds,
  } = useShellDrafts(projects.projects, selectedRow?.id, onSelectTask, listFocus);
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
        setDialog({
          kind: "rename",
          target: { type: "task", id, name: task.title, value: task.title },
        });
      },
      onRemove: (id) => {
        const task = findTask(id);
        if (task === undefined) return;
        setDialog({ kind: "remove", task });
      },
      onViewSource: (id) => {
        const task = findTask(id);
        if (task?.source !== undefined) setDialog({ kind: "source", task });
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
        if (task !== undefined) setDialog({ kind: "snooze", task });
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

  const addProjectShortcut = useMemo(
    () => (addProjectBinding === null ? undefined : { prefix, binding: addProjectBinding }),
    [addProjectBinding, prefix],
  );

  const chooseProjectFirst = useCallback(() => {
    newTaskOpener.current = currentOpener();
    setDialog({ kind: "chooseProject" });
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
      chooseProjectFirst();
      return;
    }
    openDraft(currentProjectId);
  }, [chooseProjectFirst, currentProjectId, openDraft]);

  const openImport = useCallback(
    (opener?: HTMLElement | null) => {
      const returnTo = opener === undefined ? currentOpener() : opener;
      // Candidates are scoped to a project, so a host with none gets one added first; the add
      // dialog then resumes this import rather than leaving the user to start it again.
      if (projects.projects.length === 0) {
        setDialog({ kind: "addProject", resume: "import", opener: returnTo });
        return;
      }
      setDialog({ kind: "import", opener: returnTo });
    },
    [projects.projects.length],
  );

  const openImportForProject = useCallback((projectId: string, opener: HTMLElement | null) => {
    setDialog({ kind: "import", opener, projectId });
  }, []);

  /** The New task picker closes under this action, so the keyboard returns to the picker's own trigger. */
  const openImportFromNewTask = useCallback(() => {
    openImport(newTaskOpener.current);
  }, [openImport]);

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
        onAddProject={() => setDialog({ kind: "addProject" })}
        onNewTask={chooseProjectFirst}
        onImportSession={importSupported ? openImport : undefined}
        onFindTask={() => setDialog({ kind: "search" })}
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
          active && dialog === null && !composerModal && !creating && taskWorkspace.prefixEnabled
        }
        status={{
          connection,
          onOpenConnection: (opener) => setDialog({ kind: "connection", opener }),
          onRetryConnection: () => client.recover(),
          onOpenConfigProblems: (opener) => setDialog({ kind: "config", opener: opener ?? null }),
        }}
      />
      {taskWorkspace.dialogs}

      {dialog !== null && (
        <ShellDialogs
          key={dialog.kind}
          dialog={dialog}
          onClose={() => setDialog(null)}
          onAddProject={() => setDialog({ kind: "addProject" })}
          projects={projects.projects}
          currentProjectId={currentProjectId}
          projectRecency={projectRecency}
          setProjectPinned={setProjectPinned}
          chatDrivers={chatCapabilities.drivers.map((driver) => driver.kind)}
          listedRows={listedRows}
          selectedRow={selectedRow}
          listFocus={listFocus}
          selectTask={selectTask}
          onSelectTask={onSelectTask}
          selectChatHit={selectChatHit}
          openDraft={openDraft}
          onImportSession={importSupported ? openImportFromNewTask : undefined}
          onImportProject={importSupported ? openImportForProject : undefined}
        />
      )}
    </>
  );
}
