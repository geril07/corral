import { WorkspaceState } from "./workspace-state.tsx";
import type { SnoozePreset } from "@corral/protocol/config";
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { copyText } from "../../common/lib/clipboard.ts";
import {
  DropdownIconButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  TooltipProvider,
  toast,
  VisualDraftCard,
  IconButton,
  VisualResizeHandle,
  VisualSearchAction,
  VisualShelfMore,
  VisualShelfToggle,
  VisualSidebar,
  VisualTaskCard,
  type VisualDraftRow,
  type VisualTaskRow,
} from "../../common/ui/index.ts";
import { ShellStatus } from "../workspace/index.ts";
import { VISUAL_SIDEBAR_MAX_WIDTH, VISUAL_SIDEBAR_MIN_WIDTH } from "./sidebar-pane.ts";
import type { VisualShellViewProps } from "./shell-types.ts";
import {
  type ShellNavigation,
  SNOOZE_SHELF_STOP,
  SNOOZE_SHELF_MORE_STOP,
  SETTLED_SHELF_STOP,
  SETTLED_SHELF_MORE_STOP,
} from "./use-shell-navigation.ts";
import { SHELF_PAGE_COUNT } from "./shelf-page.ts";
import { TaskRowMenu } from "./task-row-menu.tsx";

/** No in-flight drafts, as one stable value. */
const NO_DRAFT_IDS: readonly string[] = [];
/** No presets, for a host without a config: the menu then shows only Custom…. */
const NO_SNOOZE_PRESETS: readonly SnoozePreset[] = [];

/** How long one copy confirmation stays; each copy raises its own, so they stack at the corner. */
const COPY_TOAST_MS = 3000;

/**
 * The scroller's edge fades: each appears only while rows stay hidden on that side, so a short
 * list never looks clipped and a full one still says it can scroll without a scrollbar lane.
 */
function useScrollFade(node: HTMLDivElement | null) {
  const update = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    if (node === null) return undefined;
    const sync = () => {
      node.toggleAttribute("data-fade-top", node.scrollTop > 1);
      node.toggleAttribute(
        "data-fade-bottom",
        node.scrollTop + node.clientHeight < node.scrollHeight - 1,
      );
    };
    update.current = sync;
    node.addEventListener("scroll", sync, { passive: true });
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => {
      node.removeEventListener("scroll", sync);
      observer.disconnect();
    };
  }, [node]);
  // Mounting a page or collapsing the shelf changes the content, not the scroller's own box.
  useLayoutEffect(() => {
    update.current();
  });
}

function SidebarList({
  rows,
  projectsLoaded,
  hasProjects = false,
  tasksLoaded,
  failure,
  drafts,
  renderRow,
  shelves,
}: Pick<
  VisualShellViewProps,
  "rows" | "projectsLoaded" | "hasProjects" | "tasksLoaded" | "failure"
> & {
  renderRow: (row: VisualTaskRow) => ReactNode;
  /** The Drafts section: the same scroller, so it stays above tasks and loads with them. */
  drafts?: ReactNode | undefined;
  /** The shelves: the same scroller, so the sidebar stays one scrolling region. */
  shelves?: ReactNode | undefined;
}) {
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  useScrollFade(scroller);
  // Drafts are device-local, so they stay usable while the task list is loading or failed.
  const list =
    failure !== undefined ? (
      <div className="visual-list-state" role="alert">
        <WorkspaceState hasProjects={hasProjects} failure={failure} />
      </div>
    ) : !projectsLoaded || !tasksLoaded ? (
      <div className="visual-list-state" aria-live="polite">
        <span className="visual-list-state-title">Loading tasks…</span>
      </div>
    ) : rows.length === 0 ? (
      <div className="visual-list-state">
        <WorkspaceState hasProjects={hasProjects} failure={undefined} />
      </div>
    ) : (
      <ul className="visual-task-list" aria-label="Tasks">
        {rows.map(renderRow)}
      </ul>
    );
  return (
    <div className="visual-task-scroll" ref={setScroller}>
      {drafts}
      {list}
      {failure === undefined ? shelves : undefined}
    </div>
  );
}

/** The settled list's one id, so the disclosure's expanded state names the list it opens. */
const SETTLED_LIST_ID = "visual-settled-list";
/** The Snoozed shelf's id, one per list so `aria-controls` cannot name the other shelf. */
const SNOOZED_LIST_ID = "visual-snoozed-list";

/**
 * One shelf below the active list: the snoozed tasks or the settled ones. Collapsed, it keeps the
 * current task's row alone, so closing a shelf never hides what the main area shows.
 */
function TaskShelf({
  label,
  listId,
  listLabel,
  shown,
  hiddenCount,
  expanded,
  onToggle,
  onStep,
  onMoreStep,
  onShowMore,
  toggleRef,
  moreRef,
  renderRow,
}: {
  label: string;
  listId: string;
  listLabel: string;
  /** The rows mounted now: one page expanded, the current one alone collapsed. */
  shown: readonly VisualTaskRow[];
  /** Rows beyond the mounted page; positive ends the shelf with a Show more row. */
  hiddenCount: number;
  expanded: boolean;
  onToggle: () => void;
  /** An arrow from the disclosure: the next stop in the sidebar's order. */
  onStep: (direction: -1 | 1) => void;
  /** An arrow from Show more: the same walk, from that row's place in it. */
  onMoreStep: (direction: -1 | 1) => void;
  onShowMore: () => void;
  toggleRef: RefObject<HTMLButtonElement | null>;
  moreRef: RefObject<HTMLButtonElement | null>;
  renderRow: (row: VisualTaskRow) => ReactNode;
}) {
  return (
    <div className="visual-shelf">
      <VisualShelfToggle
        label={label}
        expanded={expanded}
        ariaControls={listId}
        onToggle={onToggle}
        onStep={onStep}
        buttonRef={toggleRef}
      />
      {/* Always mounted, so the disclosure's `aria-controls` names a real list in every state. */}
      <ul id={listId} className="visual-task-list" aria-label={listLabel}>
        {shown.map(renderRow)}
      </ul>
      {hiddenCount > 0 && (
        <VisualShelfMore
          label={`Show ${Math.min(hiddenCount, SHELF_PAGE_COUNT)} more`}
          onClick={onShowMore}
          onStep={onMoreStep}
          buttonRef={moreRef}
        />
      )}
    </div>
  );
}

export function TaskSidebar({
  shell,
  navigation,
  armed,
  prefix,
}: {
  shell: VisualShellViewProps;
  navigation: ShellNavigation;
  armed: boolean;
  prefix: string;
}) {
  const {
    rows,
    activeDraftId,
    onDiscardDraft,
    pendingDraftIds = NO_DRAFT_IDS,
    snoozePresets = NO_SNOOZE_PRESETS,
    snoozeNow = 0,
    projectsLoaded,
    hasProjects = false,
    tasksLoaded,
    failure,
    onAddProject,
    onNewTask,
    onFindTask,
    onImportSession,
    onOpenSettings,
    newTaskShortcut,
    findTaskShortcut,
    settingsShortcut,
    addProjectShortcut,
    settleShortcut,
    taskActions,
    renameShortcut,
    removeShortcut,
    status,
  } = shell;
  const {
    pane,
    sidebar: {
      drafts,
      settled,
      snoozedRows,
      shelf,
      snoozedShelf,
      newTaskButton,
      sidebarFrame,
      shelfToggle,
      settledMore,
      snoozedShelfToggle,
      snoozedMore,
      openToggleSlot,
      currentTaskId,
      shownSnoozed,
      hiddenSnoozed,
      moreSnoozed,
      shownSettled,
      hiddenSettled,
      moreSettled,
      navigate,
      showMoreSnoozed,
      showMoreSettled,
      selectRow,
      selectDraftRow,
      settleRow,
      snoozeRow,
      wakeRow,
    },
  } = navigation;
  const { hidden } = pane;
  const importTrigger = useRef<HTMLButtonElement | null>(null);
  const settle = taskActions?.onToggleSettle;
  const snooze = taskActions?.onSnooze;
  const unsnooze = taskActions?.onUnsnooze;
  // A copy answers where the window ends, not in the sidebar: the menu that asked is gone by the
  // time the clipboard settles, so the toast is the only record of what was taken. Each copy gets
  // its own card, so copying a path, then a branch, leaves both readable in the stack. A refusal
  // is high priority, which is what makes the region announce it urgently.
  const copy = useCallback((text: string, copied: string) => {
    void copyText(text, copied).then((outcome) => {
      const failed = outcome.outcome === "refused";
      toast.add({
        title: outcome.message,
        type: failed ? "error" : "success",
        priority: failed ? "high" : "low",
        timeout: COPY_TOAST_MS,
      });
    });
  }, []);
  // One card recipe for both lists: the active list and the shelf differ in their group, not in
  // their row.
  const renderRow = useCallback(
    (row: VisualTaskRow) => (
      <li key={row.id}>
        <VisualTaskCard
          row={row}
          selected={currentTaskId === row.id}
          onSelect={selectRow}
          onNavigate={navigate}
          onToggleSettle={settle === undefined ? undefined : () => settleRow(row.id)}
          onAcknowledgeWoke={
            taskActions?.onAcknowledgeWoke === undefined
              ? undefined
              : () => taskActions.onAcknowledgeWoke?.(row.id)
          }
          menu={
            taskActions === undefined ? undefined : (
              <TaskRowMenu
                row={row}
                actions={taskActions}
                onToggleSettle={settle === undefined ? undefined : settleRow}
                onSnooze={
                  snooze === undefined
                    ? undefined
                    : (id, until) => {
                        void snoozeRow(id, until).then(({ message }) => {
                          if (message !== undefined)
                            toast.add({ title: message, type: "error", priority: "high" });
                        });
                      }
                }
                onUnsnooze={unsnooze === undefined ? undefined : wakeRow}
                onSnoozeCustom={taskActions.onSnoozeCustom}
                snoozePresets={snoozePresets}
                now={snoozeNow}
                renameShortcut={renameShortcut}
                removeShortcut={removeShortcut}
                settleShortcut={settleShortcut}
                onCopy={copy}
              />
            )
          }
        />
      </li>
    ),
    [
      copy,
      currentTaskId,
      navigate,
      removeShortcut,
      renameShortcut,
      selectRow,
      settle,
      settleRow,
      settleShortcut,
      snooze,
      snoozeNow,
      snoozePresets,
      snoozeRow,
      taskActions,
      unsnooze,
      wakeRow,
    ],
  );
  const activeDraftListed = drafts.some((draft) => draft.id === activeDraftId);
  const renderDraft = useCallback(
    (draft: VisualDraftRow, index: number) => {
      const selected = draft.id === activeDraftId;
      const discardDisabled = pendingDraftIds.includes(draft.id);
      return (
        <li key={draft.id}>
          <VisualDraftCard
            row={draft}
            selected={selected}
            // With no listed open draft the first row carries the list's one Tab stop, so the
            // section is reachable without the sidebar chord; arrows move from there.
            tabbable={selected || (!activeDraftListed && index === 0)}
            onSelect={selectDraftRow}
            onNavigate={navigate}
            onDiscard={(id) => onDiscardDraft?.(id)}
            discardDisabled={discardDisabled}
            menu={
              onDiscardDraft === undefined ? undefined : (
                <DropdownMenuItem
                  variant="destructive"
                  icon="remove"
                  disabled={discardDisabled}
                  onClick={() => onDiscardDraft(draft.id)}
                >
                  Discard draft
                </DropdownMenuItem>
              )
            }
          />
        </li>
      );
    },
    [activeDraftId, activeDraftListed, navigate, onDiscardDraft, pendingDraftIds, selectDraftRow],
  );
  const draftsSection =
    drafts.length === 0 ? undefined : (
      <section className="visual-drafts" aria-labelledby="visual-drafts-heading">
        <h2 id="visual-drafts-heading" className="visual-draft-heading">
          Drafts
        </h2>
        <ul className="visual-task-list" aria-label="Drafts">
          {drafts.map(renderDraft)}
        </ul>
      </section>
    );

  const shelves =
    snoozedRows.length + settled.length === 0 ? undefined : (
      <div className="visual-shelves">
        {snoozedRows.length > 0 && (
          <TaskShelf
            label={`Snoozed (${snoozedRows.length})`}
            listId={SNOOZED_LIST_ID}
            listLabel="Snoozed tasks"
            shown={shownSnoozed}
            hiddenCount={moreSnoozed ? hiddenSnoozed : 0}
            expanded={snoozedShelf.expanded}
            onToggle={snoozedShelf.toggle}
            onStep={(direction) => navigate(SNOOZE_SHELF_STOP, direction)}
            onMoreStep={(direction) => navigate(SNOOZE_SHELF_MORE_STOP, direction)}
            onShowMore={showMoreSnoozed}
            toggleRef={snoozedShelfToggle}
            moreRef={snoozedMore}
            renderRow={renderRow}
          />
        )}
        {settled.length > 0 && (
          <TaskShelf
            label={`Settled (${settled.length})`}
            listId={SETTLED_LIST_ID}
            listLabel="Settled tasks"
            shown={shownSettled}
            hiddenCount={moreSettled ? hiddenSettled : 0}
            expanded={shelf.expanded}
            onToggle={shelf.toggle}
            onStep={(direction) => navigate(SETTLED_SHELF_STOP, direction)}
            onMoreStep={(direction) => navigate(SETTLED_SHELF_MORE_STOP, direction)}
            onShowMore={showMoreSettled}
            toggleRef={shelfToggle}
            moreRef={settledMore}
            renderRow={renderRow}
          />
        )}
      </div>
    );

  return (
    <VisualSidebar
      frameRef={sidebarFrame}
      width={pane.width}
      hidden={pane.hidden}
      resizing={pane.resizing}
      resize={
        !pane.hidden ? (
          <VisualResizeHandle
            width={pane.width}
            min={VISUAL_SIDEBAR_MIN_WIDTH}
            max={Math.min(VISUAL_SIDEBAR_MAX_WIDTH, pane.maxWidth)}
            onResize={pane.setWidth}
            onResizeStart={pane.beginResize}
            onResizeEnd={pane.endResize}
          />
        ) : undefined
      }
    >
      <div className="visual-sidebar-header">
        <span className="visual-wordmark">Corral</span>
        <span className="visual-toggle-slot" ref={openToggleSlot} aria-hidden="true" />
      </div>
      <div className="visual-sidebar-actions">
        {onFindTask !== undefined && (
          <VisualSearchAction
            label="Search tasks and messages"
            shortcut={findTaskShortcut}
            onClick={onFindTask}
          />
        )}
        <IconButton
          size="chrome"
          label="New task"
          icon="add"
          onClick={onNewTask}
          shortcut={newTaskShortcut}
          ref={newTaskButton}
          disabledReason={
            onNewTask === undefined ? "Creating tasks is unavailable here." : undefined
          }
        />
        <DropdownMenu>
          <DropdownIconButton
            label="More task actions"
            icon="more"
            disabled={onImportSession === undefined}
            buttonRef={importTrigger}
          />
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              icon="chat"
              disabled={onImportSession === undefined}
              onClick={() => onImportSession?.(importTrigger.current)}
            >
              Import session
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <TooltipProvider>
        <SidebarList
          rows={rows}
          projectsLoaded={projectsLoaded}
          hasProjects={hasProjects}
          tasksLoaded={tasksLoaded}
          failure={failure}
          drafts={draftsSection}
          renderRow={renderRow}
          shelves={shelves}
        />
      </TooltipProvider>
      {status === undefined ? (
        <div className="visual-sidebar-footer">
          <IconButton
            size="chrome"
            label="Settings"
            icon="settings"
            onClick={onOpenSettings}
            shortcut={settingsShortcut}
            disabledReason={
              onOpenSettings === undefined ? "Settings is unavailable here." : undefined
            }
          />
          <IconButton
            size="chrome"
            label="Add project"
            icon="add-project"
            onClick={onAddProject}
            shortcut={addProjectShortcut}
            disabledReason={
              onAddProject === undefined ? "Adding projects is unavailable here." : undefined
            }
          />
        </div>
      ) : !hidden ? (
        <ShellStatus
          placement="footer"
          armed={armed}
          prefix={prefix}
          onOpenConfigProblems={status.onOpenConfigProblems}
          actions={
            <>
              <IconButton
                size="chrome"
                label="Settings"
                icon="settings"
                onClick={onOpenSettings}
                shortcut={settingsShortcut}
                disabledReason={
                  onOpenSettings === undefined ? "Settings is unavailable here." : undefined
                }
              />
              <IconButton
                size="chrome"
                label="Add project"
                icon="add-project"
                onClick={onAddProject}
                shortcut={addProjectShortcut}
                disabledReason={
                  onAddProject === undefined ? "Adding projects is unavailable here." : undefined
                }
              />
            </>
          }
        />
      ) : null}
    </VisualSidebar>
  );
}
