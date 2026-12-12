import { describeError } from "@corral/client/rpc-errors";
import type { Project } from "@corral/protocol/rpc";
import { useMemo, useState, type ComponentProps } from "react";
import {
  Button,
  Hint,
  Icon,
  IconButton,
  PickerAutocomplete,
  PickerToastProvider,
  TaskDialog,
  usePickerToast,
} from "../../common/ui/index.ts";

/** The sentinel item "No project" joins the same list as the projects; project ids are hex. */
const NO_PROJECT = "__no_project__";
const NO_PROJECT_LABEL = "No project";

export interface ProjectChoiceDialogProps {
  projects: readonly Project[];
  projectRecency: ReadonlyMap<string | null, number>;
  onChoose: (projectId: string | null) => void;
  /** Pins or unpins a project; the `projects.watch` update carries the new state back. */
  onSetPinned: (id: string, pinned: boolean) => Promise<void>;
  onClose: () => void;
  /** The New task frame's way into a past session; absent when the host cannot import one. */
  onImportSession?: (() => void) | undefined;
  /** Lets a composer return the keyboard to its prompt instead of the trigger that opened this. */
  finalFocus?: ComponentProps<typeof TaskDialog>["finalFocus"];
}

/**
 * The pointer/keyboard entry to a draft when the project is not decided yet. The scratch choice
 * needs no fake project, even on an empty install. The
 * composer's project name opens this same picker, pins included.
 */
export function ProjectChoiceDialog({
  projects,
  projectRecency,
  onChoose,
  onSetPinned,
  onClose,
  onImportSession,
  finalFocus,
}: ProjectChoiceDialogProps) {
  return (
    <PickerToastProvider>
      <TaskDialog
        title="New task"
        description="Choose a project, or start a scratch task without one."
        layout="path-picker"
        showCloseButton={false}
        onClose={onClose}
        finalFocus={finalFocus}
      >
        <ProjectChoiceList
          projects={projects}
          projectRecency={projectRecency}
          onChoose={onChoose}
          onSetPinned={onSetPinned}
          onClose={onClose}
          onImportSession={onImportSession}
        />
      </TaskDialog>
    </PickerToastProvider>
  );
}

function ProjectChoiceList({
  projects,
  projectRecency,
  onChoose,
  onSetPinned,
  onClose,
  onImportSession,
}: ProjectChoiceDialogProps) {
  const [query, setQuery] = useState("");
  const toast = usePickerToast();
  const { byId, items } = useMemo(() => {
    const projectsById = new Map(projects.map((project) => [project.id, project]));
    // Pinned projects keep server order; their task history never reorders them.
    const pinned: string[] = [];
    const unpinned = [NO_PROJECT];
    for (const project of projects) {
      (project.pinnedAt === null ? unpinned : pinned).push(project.id);
    }
    unpinned.sort((left, right) => {
      const leftProject = projectsById.get(left);
      const rightProject = projectsById.get(right);
      const leftTime = projectRecency.get(leftProject?.id ?? null) ?? -Infinity;
      const rightTime = projectRecency.get(rightProject?.id ?? null) ?? -Infinity;
      if (leftTime !== rightTime) return rightTime - leftTime;
      return (leftProject?.name ?? NO_PROJECT_LABEL).localeCompare(
        rightProject?.name ?? NO_PROJECT_LABEL,
      );
    });
    return { byId: projectsById, items: [...pinned, ...unpinned] };
  }, [projects, projectRecency]);
  const searchText = (item: string): string => {
    if (item === NO_PROJECT) return NO_PROJECT_LABEL;
    const project = byId.get(item);
    return project === undefined ? "" : `${project.name} ${project.path}`;
  };
  const matches = (item: string, value: string) =>
    searchText(item).toLowerCase().includes(value.trim().toLowerCase());
  const choose = (item: string) => onChoose(item === NO_PROJECT ? null : item);
  const setPinned = (project: Project, pinned: boolean) => {
    void onSetPinned(project.id, pinned).catch((error: unknown) => {
      // A failed pin changes nothing locally: the list keeps the last state the server confirmed.
      toast.add({
        id: `project-pin-${project.id}`,
        title: pinned ? "Could not pin project" : "Could not unpin project",
        description: describeError(error),
        type: "error",
      });
    });
  };
  return (
    <PickerAutocomplete
      label="Projects"
      inputLabel="Search projects"
      placeholder="Search projects"
      items={items}
      query={query}
      onQueryChange={setQuery}
      filter={matches}
      itemToStringValue={searchText}
      itemLabel={(item) => byId.get(item)?.name ?? NO_PROJECT_LABEL}
      itemLayout={(item) => (item === NO_PROJECT ? undefined : "two-line")}
      renderAction={
        onImportSession === undefined
          ? undefined
          : () => (
              <IconButton label="Import agent session" icon="import" onClick={onImportSession} />
            )
      }
      renderItem={(item) => {
        if (item === NO_PROJECT) return <NoProjectRow />;
        const project = byId.get(item);
        if (project === undefined) return null;
        return (
          <ProjectRow project={project} onSetPinned={(pinned) => setPinned(project, pinned)} />
        );
      }}
      onChoose={choose}
      onEnter={(active) => {
        if (active !== undefined) choose(active);
      }}
      onClose={onClose}
    />
  );
}

function NoProjectRow() {
  return (
    <>
      <Icon name="no-project" />
      <span className="min-w-0 flex-1 truncate text-left">{NO_PROJECT_LABEL}</span>
    </>
  );
}

function ProjectRow({
  project,
  onSetPinned,
}: {
  project: Project;
  onSetPinned: (pinned: boolean) => void;
}) {
  return (
    <>
      <Icon name="project" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 text-left">
        <span className="truncate">{project.name}</span>
        <span className="truncate text-xs text-muted-foreground">{project.path}</span>
      </span>
      <PinAction project={project} onSetPinned={onSetPinned} />
    </>
  );
}

function PinAction({
  project,
  onSetPinned,
}: {
  project: Project;
  onSetPinned: (pinned: boolean) => void;
}) {
  const pinned = project.pinnedAt !== null;
  const label = pinned ? "Unpin" : "Pin";
  return (
    <span
      className={
        pinned
          ? "group/project-pin flex shrink-0 items-center"
          : "flex shrink-0 items-center opacity-0 group-focus-within/picker-row:opacity-100 group-hover/picker-row:opacity-100"
      }
    >
      <Hint content={label}>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={`${label} ${project.name}`}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onSetPinned(!pinned);
          }}
        >
          <span className={pinned ? "group-hover/project-pin:hidden" : undefined}>
            <Icon name="pin" size="row" />
          </span>
          {pinned && (
            <span className="hidden group-hover/project-pin:block">
              <Icon name="unpin" size="row" />
            </span>
          )}
        </Button>
      </Hint>
    </span>
  );
}
