export function WorkspaceState({
  hasProjects,
  failure,
  main = false,
}: {
  hasProjects: boolean;
  failure: string | undefined;
  main?: boolean;
}) {
  return (
    <>
      <span className={main ? "visual-main-empty-title" : "visual-list-state-title"}>
        {failure !== undefined ? "The workspace could not load." : "No active tasks."}
      </span>
      <span className={main ? undefined : "visual-list-state-detail"}>
        {failure ??
          (hasProjects
            ? "Start one with New task."
            : "Add a project, or start without one with New task.")}
      </span>
    </>
  );
}
