import { taskSettingsFor, type ClientConfig, type ConfigProblem } from "@corral/protocol/config";
import type { Project, ProjectBaseRefs } from "@corral/protocol/rpc";
import { useEffect, useMemo, useState, type RefObject } from "react";
import { configuredDefaultProblem, configuredProfileProblem } from "./configured-problem.ts";
import { defaultWorkspace, workspaceChoices } from "./new-task-defaults.ts";
import { useProjectBaseRefs } from "./project-base-refs.tsx";
import type { TaskComposerDraft } from "./task-composer-draft.ts";

type Picker = "project" | "agent" | "workspace" | "branch";

export interface ComposerContextProps {
  projects: readonly Project[];
  config: ClientConfig;
  configProblems: readonly ConfigProblem[];
  draft: TaskComposerDraft;
  loadBaseRefs: (projectId: string, signal: AbortSignal) => Promise<ProjectBaseRefs>;
  focusRequest: number;
  onModalChange: (open: boolean) => void;
}

export function useTaskComposerContext(
  {
    projects,
    config,
    configProblems,
    draft,
    loadBaseRefs,
    focusRequest,
    onModalChange,
  }: ComposerContextProps,
  field: RefObject<HTMLElement | null>,
  surface: "chat" | "terminal",
) {
  const [picker, setPicker] = useState<Picker | null>(null);
  const modal =
    surface === "terminal" ? picker !== null : picker === "project" || picker === "agent";
  useEffect(() => {
    onModalChange(modal);
  }, [modal, onModalChange]);
  // Closing a draft with a picker open must release the shell's prefix shortcuts.
  useEffect(() => () => onModalChange(false), [onModalChange]);
  useEffect(() => {
    if (focusRequest !== 0) field.current?.focus();
  }, [field, focusRequest]);

  // Wait for the popup to restore focus to its trigger first.
  const focusSoon = () => requestAnimationFrame(() => field.current?.focus());
  const onPickerChange = (name: Picker) => (open: boolean) =>
    setPicker((current) => (open ? name : current === name ? null : current));

  const project = projects.find((candidate) => candidate.id === draft.projectId);
  const projectMissing = draft.projectId !== null && project === undefined;
  const settings = project === undefined ? config.tasks : taskSettingsFor(config, project.path);
  const settingsPath = project === undefined ? "tasks" : `projects."${project.path}"`;
  const configuredDisabled =
    configuredProfileProblem(configProblems, settingsPath, settings.profile.value) ??
    configuredDefaultProblem(settings, config.agents);

  const { data, status, error } = useProjectBaseRefs(loadBaseRefs, project?.id);
  const branchNames = useMemo(() => [...(data?.local ?? []), ...(data?.remote ?? [])], [data]);
  const choices =
    surface === "terminal"
      ? workspaceChoices(branchNames, draft.workspaceKey)
      : workspaceChoices([]);
  const workspace =
    choices.find((choice) => choice.key === draft.workspaceKey) ?? defaultWorkspace(settings);
  const checkoutBranch = data === undefined ? undefined : (data.currentBranch ?? "HEAD");
  const worktreeBase = draft.baseBranch ?? project?.defaultBaseBranch ?? "";
  const remoteBaseRefs = new Set(data?.remote ?? []);
  // Enter confirms the current base even if it is no longer listed.
  const baseRefChoices =
    worktreeBase === ""
      ? branchNames
      : [worktreeBase, ...branchNames.filter((name) => name !== worktreeBase)];
  return {
    project,
    projectMissing,
    settings,
    configuredDisabled,
    choices,
    workspace,
    checkoutBranch,
    worktreeBase,
    remoteBaseRefs,
    baseRefChoices,
    baseRefStatus: status,
    baseRefError: error,
    picker,
    onPickerChange,
    focusSoon,
  };
}
