import { describeError } from "@corral/client/rpc-errors";
import { taskSettingsFor } from "@corral/protocol/config";
import type { CreateTaskInput, Project, Task } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { toast, type VisualDraftRow } from "../../common/ui/index.ts";
import { useCorralClient } from "../connection/index.ts";
import { useConfig } from "../keymap/index.ts";
import {
  describeLaunchError,
  projectLaunchConfigured,
  resolveNewTaskLaunch,
} from "../sessions/index.ts";
import type { TaskComposerDraft } from "../tasks/index.ts";
import {
  draftForProject,
  draftHasContent,
  newTaskDraft,
  remainingDiscardedDraft,
  updateDraftComposer,
  type TaskDraft,
} from "./task-drafts.ts";
import { useTaskDrafts } from "./use-task-drafts.ts";
import type { VisualRowFocus } from "./shell-types.ts";
import { projectInitial } from "./visual-status.ts";
import { reportFailure } from "./report-failure.ts";

const DISCARD_TOAST_ID = "draft-discard";
const EMPTY_MODEL_MEMORY = { loaded: false, memory: null, revision: 0 } as const;
const NOOP_SUBSCRIBE = () => () => {};
const NO_MODEL_MEMORY = () => EMPTY_MODEL_MEMORY;

/** The first line of what the user typed, which is what a draft row shows under its project. */
function draftPreview(draft: TaskDraft): string {
  return draft.composer.prompt.trim().split("\n", 1)[0]?.trim() ?? "";
}

/** The failure map without one draft's entry; the same map when it had none. */
function withoutError(errors: ReadonlyMap<number, string>, key: number) {
  if (!errors.has(key)) return errors;
  const next = new Map(errors);
  next.delete(key);
  return next;
}

export function useShellDrafts(
  projects: readonly Project[],
  selectedRowId: string | undefined,
  onSelectTask: (id: string | null) => void,
  listFocus: RefObject<VisualRowFocus | null>,
) {
  const client = useCorralClient();
  const { config, loaded: configLoaded, profiles } = useConfig();
  const modelMemory = useSyncExternalStore(
    client.modelMemory?.subscribe ?? NOOP_SUBSCRIBE,
    client.modelMemory ? () => client.modelMemory.getSnapshot() : NO_MODEL_MEMORY,
  );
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
  // The current selection at the moment a discard finishes, so Undo can tell whether the user
  // has chosen something else since.
  const selectedRowIdRef = useRef<string | undefined>(selectedRowId);
  useEffect(() => {
    selectedRowIdRef.current = selectedRowId;
  }, [selectedRowId]);
  // Selecting the row that was already current is still a user choice: the id alone cannot tell
  // it from the selection a discard left behind, so the count can.
  const selectionEpoch = useRef(0);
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
  }, [hideDraft, listFocus]);

  const updateDraft = useCallback(
    (next: TaskComposerDraft) => {
      const id = activeDraftIdRef.current;
      if (id === undefined) return;
      const update = updateDraftComposer(draftsRef.current, id, next);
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
        projectId === null ? undefined : projects.find((candidate) => candidate.id === projectId);
      const settings = project === undefined ? config.tasks : taskSettingsFor(config, project.path);
      // Before the server's config and shared memory arrive, the defaults may not name the real
      // agent; leave the draft unpinned so it follows what loads instead of freezing a placeholder.
      // A remembered default also stays unpinned so the composer can reconcile it against the
      // model catalog until the user explicitly picks a model in the draft.
      const opening =
        configLoaded &&
        modelMemory.loaded &&
        (projectLaunchConfigured(settings, project) || modelMemory.memory === null)
          ? resolveNewTaskLaunch({
              settings,
              projectTemplate: project,
              profiles,
              agents: config.agents,
              acpAgents: config.acpAgents,
              memory: modelMemory.memory,
            })
          : undefined;
      // One draft per project, reused (T3): an existing draft comes back with its text and picks.
      const existing = draftForProject(draftsRef.current, projectId);
      // New task for another project is another draft the user chose; reopening the discarded
      // composer through Undo would steal it. The same project's fresh empty composer is the
      // placeholder the restored draft replaces.
      if (discardUndo.current?.draft.composer.projectId !== projectId) selectionEpoch.current += 1;
      if (existing === undefined) {
        // Pin the launch the draft opened with. A later config edit then shows an invalidation
        // instead of silently swapping the runtime under the same prompt.
        const opened = newTaskDraft(projectId, opening);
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
      modelMemory.loaded,
      modelMemory.memory,
      profiles,
      projects,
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

  const focusDraftOrFallback = useCallback(
    (id: string | undefined) => {
      requestAnimationFrame(() => {
        const target = id === undefined ? null : listFocus.current?.draftElement(id);
        if (target !== null && target !== undefined) {
          target.focus();
          return;
        }
        listFocus.current?.fallbackElement()?.focus();
      });
    },
    [listFocus],
  );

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
      const epoch = selectionEpoch.current;
      const visible = current.filter(draftHasContent);
      const rowIndex = visible.findIndex((draft) => draft.id === id);
      const focusAfter =
        rowIndex === -1 ? undefined : (visible[rowIndex + 1]?.id ?? visible[rowIndex - 1]?.id);
      changeDrafts((all) => all.filter((entry) => entry.id !== id));
      clearDiscardUndo();
      const undo = {
        draft: discarded,
        wasActive,
        selectedRowId: selectedRowIdRef.current,
        selectionEpoch: epoch,
      };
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

  const selectTask = useCallback(
    (id: string | null) => {
      selectionEpoch.current += 1;
      hideDraft();
      onSelectTask(id);
    },
    [hideDraft, onSelectTask],
  );

  const createTask = useCallback(
    (input: CreateTaskInput) => {
      const submitted = activeDraft;
      if (submitted === undefined) return;
      // A second submit for the same draft incarnation must not start another create before
      // React has committed the busy state.
      if (creatingKeysRef.current.includes(submitted.key)) return;
      const existingIds = new Set(client.tasks.getSnapshot().tasks.map((task) => task.id));
      const finishCreatedTask = (task: Task) => {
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
        // sent fields and stay.
        const remaining = remainingDiscardedDraft(current, input);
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
      };
      const submittedPrompt = (input.prompt ?? "").trim();
      const matchesSubmitted = (tasks: readonly Task[]) =>
        tasks.find(
          (task) =>
            !existingIds.has(task.id) &&
            task.projectId === input.projectId &&
            (task.prompt ?? "").trim() === submittedPrompt,
        );
      const probeCreatedTask = async (): Promise<Task | undefined> => {
        const fromStore = matchesSubmitted(client.tasks.getSnapshot().tasks);
        if (fromStore !== undefined) return fromStore;
        try {
          const stream = await client.connection.api.tasks.watch();
          const iterator = stream[Symbol.asyncIterator]();
          try {
            const first = await iterator.next();
            if (!first.done) {
              return matchesSubmitted(first.value);
            }
          } finally {
            await iterator.return?.().catch(() => {});
          }
        } catch {
          // The probe itself failed; fall through to the ambiguous-outcome notice.
        }
        return matchesSubmitted(client.tasks.getSnapshot().tasks);
      };

      setCreating(submitted.key, true);
      setCreateErrors((errors) => withoutError(errors, submitted.key));
      void client.connection.api.tasks
        .create(input)
        .then(finishCreatedTask)
        .catch(async (error: unknown) => {
          const typedRefusal =
            typeof error === "object" && error !== null && Reflect.get(error, "defined") === true;
          if (!typedRefusal) {
            const created = await probeCreatedTask();
            if (created !== undefined) {
              finishCreatedTask(created);
              toast.add({ title: "Task created" });
              return;
            }
          }
          const message = typedRefusal
            ? (describeLaunchError(error) ?? describeError(error))
            : "Could not confirm whether the task was created. Check the task list before trying again.";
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

  // The sidebar lists only drafts with typed content; the open composer can still be blank, so a
  // blank draft is simply absent from the list rather than a row with nothing to say.
  const draftRows = useMemo<VisualDraftRow[]>(
    () =>
      drafts.filter(draftHasContent).map((entry) => {
        const project =
          entry.composer.projectId === null
            ? undefined
            : projects.find((candidate) => candidate.id === entry.composer.projectId);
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
    [drafts, projects],
  );
  const pendingDraftIds = useMemo(
    () => drafts.filter((entry) => creatingKeys.includes(entry.key)).map((entry) => entry.id),
    [creatingKeys, drafts],
  );

  return {
    activeDraft,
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
  };
}
