import { describeError } from "@corral/client/rpc-errors";
import { activeAfterClose } from "@corral/client/terminal-selection";
import type { ChatSearchResult, Project, Task } from "@corral/protocol/rpc";
import { workspaceMissingPath } from "@corral/protocol/workspace";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from "react";
import { firstFocusable, toast, type VisualTaskRow } from "../../common/ui/index.ts";
import { ConnectionRecoveryDialog, useCorralClient } from "../connection/index.ts";
import { ConfigProblemsDialog, useConfig } from "../keymap/index.ts";
import { AddProjectDialog, ProjectChoiceDialog } from "../projects/index.ts";
import {
  RemoveTaskDialog,
  SnoozeDialog,
  TaskSourceDialog,
  workspaceGoneNotice,
} from "../tasks/index.ts";
import {
  ImportSessionDialog,
  RenameDialog,
  SearchDialog,
  type RenameTarget,
} from "../workspace/index.ts";
import type { VisualRowFocus } from "./shell-types.ts";
import { reportFailure } from "./report-failure.ts";

export type ShellDialog =
  | { kind: "search" }
  | { kind: "import"; opener: HTMLElement | null; projectId?: string }
  /** `resume` continues the flow that needed a project: the import the user asked for. */
  | { kind: "addProject"; resume?: "import"; opener?: HTMLElement | null }
  | { kind: "chooseProject" }
  | { kind: "rename"; target: RenameTarget }
  | { kind: "remove"; task: Task }
  | { kind: "source"; task: Task }
  | { kind: "snooze"; task: Task }
  | { kind: "connection"; opener: HTMLElement }
  | { kind: "config"; opener: HTMLElement | null };

interface ShellDialogsProps {
  dialog: ShellDialog;
  onClose: () => void;
  onAddProject: () => void;
  projects: readonly Project[];
  currentProjectId: string | null;
  projectRecency: ReadonlyMap<string | null, number>;
  setProjectPinned: (id: string, pinned: boolean) => Promise<void>;
  chatDrivers: ComponentProps<typeof ImportSessionDialog>["chatDrivers"];
  listedRows: readonly VisualTaskRow[];
  selectedRow: VisualTaskRow | undefined;
  listFocus: RefObject<VisualRowFocus | null>;
  selectTask: (id: string) => void;
  onSelectTask: (id: string) => void;
  selectChatHit: (hit: ChatSearchResult, query: string) => void;
  openDraft: (projectId: string | null) => void;
  /** Opens the importer from the New task frame; absent when the host cannot import. */
  onImportSession?: (() => void) | undefined;
  /** Reopens the importer on the project the user just added, instead of ending the flow. */
  onImportProject?: ((projectId: string, opener: HTMLElement | null) => void) | undefined;
}

export function ShellDialogs({
  dialog,
  onClose,
  onAddProject,
  projects,
  currentProjectId,
  projectRecency,
  setProjectPinned,
  chatDrivers,
  listedRows,
  selectedRow,
  listFocus,
  selectTask,
  onSelectTask,
  selectChatHit,
  openDraft,
  onImportSession,
  onImportProject,
}: ShellDialogsProps) {
  const client = useCorralClient();
  const { config, profiles, agents: agentAvailability } = useConfig();
  // Whether the open project choice ended in a draft. The picker is replaced by the composer in one
  // commit, so the dialog's final-focus callback reads this ref instead of the render it closed in.
  const pickedProject = useRef(false);
  // The project registered by this dialog's Add. The dialog closes itself after a successful add,
  // so the close path is where the import that asked for a project resumes.
  const addedProject = useRef<string | undefined>(undefined);
  // A search choice hands the keyboard to the new pane; a cancel returns to the shell.
  const searchChosen = useRef(false);
  const removeSucceeded = useRef(false);
  const removeCurrent = useRef<string | undefined>(undefined);
  const removeNext = useRef<string | undefined>(undefined);
  const browse = useCallback(
    (path: string, signal: AbortSignal) =>
      client.connection.api.projects.directories({ path }, { signal }),
    [client],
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

  // One stable function: the dialog debounces on its identity, so a re-render must not restart it.
  const searchMessages = useCallback(
    (query: string) => client.connection.api.chat.search({ query }).then((page) => page.results),
    [client],
  );

  const [workspaceMissing, setWorkspaceMissing] = useState(false);
  useEffect(() => {
    if (dialog.kind !== "remove" || !dialog.task.ownsWorktree) return undefined;
    let cancelled = false;
    // `tasks.remove` returns nothing, so the question is answered before it is asked: the
    // `changes.files` read tells whether the directory is already gone.
    void client.connection.api.changes
      .files({ id: dialog.task.id })
      .then((snapshot) => {
        if (!cancelled)
          setWorkspaceMissing(workspaceMissingPath(snapshot.error ?? "") !== undefined);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, dialog]);
  switch (dialog.kind) {
    case "search":
      return (
        <SearchDialog
          rows={listedRows}
          searchMessages={searchMessages}
          onOpen={(id) => {
            searchChosen.current = true;
            selectTask(id);
          }}
          onReveal={(hit, query) => {
            searchChosen.current = true;
            selectChatHit(hit, query);
          }}
          // A chosen row's pane owns the keyboard; a cancel returns to the shell's current row
          // or tab, because the search control is not a live target after the dialog closes.
          finalFocus={() =>
            searchChosen.current ? false : (listFocus.current?.fallbackElement() ?? false)
          }
          onClose={() => {
            searchChosen.current = false;
            onClose();
          }}
        />
      );
    case "import":
      return (
        <ImportSessionDialog
          client={client}
          projects={projects}
          projectId={dialog.projectId ?? currentProjectId}
          config={config}
          profiles={profiles}
          agents={config.agents}
          agentAvailability={agentAvailability}
          chatDrivers={chatDrivers}
          onAddProject={onAddProject}
          onOpenTask={selectTask}
          onImported={selectTask}
          opener={dialog.opener}
          onClose={onClose}
        />
      );
    case "addProject":
      return (
        <AddProjectDialog
          onBrowse={browse}
          onAdd={async (path) => {
            const project = await client.connection.api.projects.add({ path });
            addedProject.current = project.id;
          }}
          onClose={() => {
            const projectId = addedProject.current;
            if (
              dialog.resume === "import" &&
              onImportProject !== undefined &&
              projectId !== undefined
            ) {
              onImportProject(projectId, dialog.opener ?? null);
              return;
            }
            onClose();
          }}
        />
      );
    case "chooseProject":
      return (
        <ProjectChoiceDialog
          projects={projects}
          projectRecency={projectRecency}
          onChoose={(id) => {
            pickedProject.current = true;
            openDraft(id);
            onClose();
          }}
          onSetPinned={setProjectPinned}
          onImportSession={onImportSession}
          // A chosen project hands the keyboard to the prompt, which the composer focuses on mount;
          // `false` tells the dialog not to restore its opener on top of it. A cancelled picker
          // keeps the dialog's default (`null`), which returns to the New task button.
          finalFocus={() => (pickedProject.current ? false : null)}
          onClose={onClose}
        />
      );
    case "rename":
      return (
        <RenameDialog
          target={dialog.target}
          onSave={(name) => saveRename(dialog.target, name)}
          onClose={onClose}
        />
      );
    case "remove":
      return (
        <RemoveTaskDialog
          task={dialog.task}
          workspaceMissing={workspaceMissing}
          loadLiveBranch={
            dialog.task.ownsWorktree
              ? () =>
                  client.connection.api.changes
                    .finish({ id: dialog.task.id })
                    .then((finish) => finish.branch)
              : undefined
          }
          finalFocus={() => {
            const fallback = listFocus.current?.fallbackElement();
            if (!removeSucceeded.current)
              return firstFocusable(listFocus.current?.rowElement(dialog.task.id), fallback);
            // A removal that was not current must not move the keyboard off the current row.
            const id =
              removeCurrent.current === dialog.task.id ? removeNext.current : removeCurrent.current;
            return firstFocusable(
              id === undefined ? null : listFocus.current?.rowElement(id),
              fallback,
            );
          }}
          onRemove={(force) => removeTask(dialog.task, force)}
          onClose={onClose}
        />
      );
    case "source":
      return dialog.task.source === undefined ? null : (
        <TaskSourceDialog
          source={dialog.task.source}
          taskTitle={dialog.task.title}
          finalFocus={() =>
            firstFocusable(
              listFocus.current?.rowElement(dialog.task.id),
              listFocus.current?.fallbackElement(),
            ) ?? false
          }
          onClose={onClose}
        />
      );
    case "snooze":
      return (
        <SnoozeDialog
          taskTitle={dialog.task.title}
          finalFocus={() =>
            firstFocusable(
              listFocus.current?.rowElement(dialog.task.id),
              listFocus.current?.fallbackElement(),
            ) ?? false
          }
          onSnooze={async (snoozedUntil) => {
            // Through the shell handle, not the action: the dialog gets the same selection handoff
            // as the row menu, and the answer's sentence for a refusal.
            const outcome = await listFocus.current?.snooze(dialog.task.id, snoozedUntil);
            if (outcome?.accepted === true) return null;
            return outcome?.message ?? "The snooze was not recorded.";
          }}
          onClose={onClose}
        />
      );
    case "connection":
      return (
        <ConnectionRecoveryDialog
          finalFocus={() =>
            firstFocusable(dialog.opener, listFocus.current?.fallbackElement()) ?? false
          }
          onClose={onClose}
        />
      );
    case "config":
      return (
        <ConfigProblemsDialog
          finalFocus={() =>
            firstFocusable(dialog.opener, listFocus.current?.fallbackElement()) ?? false
          }
          onClose={onClose}
        />
      );
    default:
      return dialog satisfies never;
  }
}
