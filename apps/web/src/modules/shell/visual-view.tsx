import { WorkspaceState } from "./workspace-state.tsx";
import { focusAreaMarker } from "../../common/focus/index.ts";
import { HintGroup, IconButton, type VisualTaskRow } from "../../common/ui/index.ts";
import { ConnectionBanner } from "../connection/index.ts";
import { CommandPaletteDialog } from "../keymap/index.ts";
import { ShellStatus } from "../workspace/index.ts";
import type { VisualShellViewProps } from "./shell-types.ts";
import { TaskSidebar } from "./task-sidebar.tsx";
import { useShellNavigation } from "./use-shell-navigation.ts";
import { useShellCommands } from "./use-shell-commands.ts";

export type {
  VisualShellViewProps,
  VisualTaskActions,
  VisualRowFocus,
  SnoozeOutcome,
} from "./shell-types.ts";
export function TaskMain({ row }: { row: VisualTaskRow }) {
  return (
    <div className="visual-main-task">
      <span className="visual-project-avatar" aria-hidden="true">
        {row.projectInitial}
      </span>
      <span className="visual-main-project">{row.project}</span>
      <span className="visual-main-divider" aria-hidden="true">
        /
      </span>
      <h1 className="visual-main-title">{row.title}</h1>
    </div>
  );
}

function EmptyMain({
  rows,
  hasProjects,
  failure,
}: {
  rows: readonly VisualTaskRow[];
  hasProjects: boolean;
  failure: string | undefined;
}) {
  return (
    <div className="visual-main-empty">
      {failure !== undefined || rows.length === 0 ? (
        <WorkspaceState hasProjects={hasProjects} failure={failure} main />
      ) : (
        <>
          <span className="visual-main-empty-title">No task selected.</span>
          <span>Choose a task in the sidebar.</span>
        </>
      )}
    </div>
  );
}

/**
 * The whole shell's presentation. Production passes live store rows; the review host passes
 * fixtures through this same component, never through a copy of it.
 */
export function VisualShellView(props: VisualShellViewProps) {
  const {
    rows,
    hasProjects = false,
    failure,
    shortcut,
    main,
    taskHeader,
    taskHeaderActions,
    workingNotice,
    chrome,
    companion,
    mainFill = false,
    status,
  } = props;
  const navigation = useShellNavigation(props);
  const {
    pane,
    selected,
    shellRef,
    mainRef,
    toggleLayer,
    toggleButton,
    closedToggleSlot,
    clearTransient,
    toggleSidebar,
  } = navigation;
  const { hidden } = pane;
  const { armed, prefix, actions, paletteOpen, paletteOpener, closePalette } = useShellCommands(
    props,
    navigation,
  );
  return (
    <div
      className="visual-shell-screen"
      ref={shellRef}
      onPointerDownCapture={clearTransient}
      onKeyDownCapture={clearTransient}
    >
      <div className="visual-toggle-handoff" ref={toggleLayer}>
        <IconButton
          size="chrome"
          label={pane.hidden ? "Show sidebar" : "Hide sidebar"}
          icon={pane.hidden ? "show-sidebar" : "hide-sidebar"}
          onClick={toggleSidebar}
          shortcut={shortcut}
          ref={toggleButton}
          aria-expanded={!pane.hidden}
          aria-controls="visual-sidebar"
        />
      </div>
      <TaskSidebar shell={props} navigation={navigation} armed={armed} prefix={prefix} />
      <main className="visual-shell-main" aria-label="Workspace" ref={mainRef}>
        {status !== undefined && (
          <ConnectionBanner
            state={status.connection}
            onOpenDetails={status.onOpenConnection}
            onRetry={status.onRetryConnection}
          />
        )}
        {hidden && status !== undefined && (
          <ShellStatus
            placement="strip"
            armed={armed}
            prefix={prefix}
            onOpenConfigProblems={status.onOpenConfigProblems}
          />
        )}
        <div className="visual-task-surface">
          {taskHeader !== undefined && (
            <div className="visual-task-header">
              <span
                className={
                  pane.hidden
                    ? "visual-toggle-slot"
                    : "visual-toggle-slot visual-toggle-slot-collapsed"
                }
                ref={closedToggleSlot}
                aria-hidden="true"
              />
              {taskHeader}
              {taskHeaderActions !== undefined && taskHeaderActions !== null && (
                <HintGroup>
                  <div className="visual-task-header-actions">{taskHeaderActions}</div>
                </HintGroup>
              )}
            </div>
          )}
          {workingNotice}
          {(taskHeader === undefined || chrome !== undefined) && (
            <div className="visual-main-chrome">
              {taskHeader === undefined && (
                <span
                  className={
                    pane.hidden
                      ? "visual-toggle-slot"
                      : "visual-toggle-slot visual-toggle-slot-collapsed"
                  }
                  ref={closedToggleSlot}
                  aria-hidden="true"
                />
              )}
              {chrome}
            </div>
          )}
          {/* The shared task header is not part of either group's focus area; the body holds the
              groups and the pane content so an empty hidden main group stays off the area cycle. */}
          <div className="visual-workspace-body" {...focusAreaMarker("main")}>
            <div
              className={
                mainFill ? "visual-main-content visual-main-content-fill" : "visual-main-content"
              }
            >
              {main !== undefined ? (
                main
              ) : selected === undefined ? (
                <EmptyMain rows={rows} hasProjects={hasProjects} failure={failure} />
              ) : (
                <TaskMain row={selected} />
              )}
            </div>
            {companion}
          </div>
        </div>
      </main>
      {paletteOpen && (
        <CommandPaletteDialog
          actions={actions}
          finalFocus={() => paletteOpener.current}
          onClose={closePalette}
        />
      )}
    </div>
  );
}
