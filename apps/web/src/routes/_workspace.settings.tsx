import { createFileRoute } from "@tanstack/react-router";
import { SettingsScreen } from "../modules/settings/index.ts";
import { NO_TASK, validateSettingsSearch } from "../modules/workspace/index.ts";

export const Route = createFileRoute("/_workspace/settings")({
  validateSearch: validateSettingsSearch,
  component: SettingsRoute,
});

function SettingsRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const close = () => {
    void navigate({ to: "/", search, replace: true });
  };
  const taskId = search.task !== undefined && search.task !== NO_TASK ? search.task : undefined;
  const context =
    taskId !== undefined
      ? { taskId }
      : search.project !== undefined
        ? { projectId: search.project }
        : {};
  return (
    <SettingsScreen onClose={close} projectTarget={search.settingsProject} context={context} />
  );
}
