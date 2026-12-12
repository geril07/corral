import {
  taskSettingsFor,
  type ClientConfig,
  type ConfigProblem,
  type LaunchProfile,
  type ResolvedTaskSettings,
} from "@corral/protocol/config";
import type { CreateTaskInput, Project, ProjectBaseRefs } from "@corral/protocol/rpc";
import { useEffect, useMemo, useRef, useState } from "react";
import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import {
  Button,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  ComposerSurface,
  FormField,
  Icon,
  Input,
} from "../../common/ui/index.ts";
import { ProjectChoiceDialog } from "../projects/index.ts";
import {
  defaultLaunch,
  launchChoice,
  launchKey,
  launchName,
  launchOptions,
  launchProblem,
} from "../sessions/index.ts";
import { configuredDefaultProblem, configuredProfileProblem } from "./configured-problem.ts";
import {
  defaultWorkspace,
  NEW_WORKTREE,
  workspaceChoices,
  type ComposerWorkspace,
} from "./new-task-defaults.ts";
import { BranchControl, useProjectBaseRefs } from "./project-base-refs.tsx";
import type { TaskComposerDraft } from "./task-composer-draft.ts";

export interface TerminalTaskComposerProps {
  projects: readonly Project[];
  projectRecency: ReadonlyMap<string | null, number>;
  config: ClientConfig;
  configProblems: readonly ConfigProblem[];
  profiles: readonly LaunchProfile[];
  draft: TaskComposerDraft;
  onDraftChange: (draft: TaskComposerDraft) => void;
  onCreate: (input: CreateTaskInput) => void;
  onCancel: () => void;
  onSetPinned: (id: string, pinned: boolean) => Promise<void>;
  loadBaseRefs: (projectId: string, signal: AbortSignal) => Promise<ProjectBaseRefs>;
  focusRequest: number;
  onModalChange: (open: boolean) => void;
  creating: boolean;
  failure: string | undefined;
}

/**
 * The prompt-free creation surface an effective `terminal` view opens: title, project, agent
 * instance and workspace, then an explicit terminal launch. Chat capabilities are deliberately
 * absent here, because the native TUI owns the conversation and this form never waits for or
 * depends on `chat.capabilities`.
 */
export function TerminalTaskComposer({
  projects,
  projectRecency,
  config,
  configProblems,
  profiles,
  draft,
  onDraftChange,
  onCreate,
  onCancel,
  onSetPinned,
  loadBaseRefs,
  focusRequest,
  onModalChange,
  creating,
  failure,
}: TerminalTaskComposerProps) {
  const title = useRef<HTMLInputElement>(null);
  const [pickingProject, setPickingProject] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const guard = useEnterGuard();

  useEffect(() => {
    if (focusRequest === 0) return;
    title.current?.focus();
  }, [focusRequest]);

  useEffect(() => {
    onModalChange(pickingProject || agentOpen || workspaceOpen || branchOpen);
  }, [agentOpen, branchOpen, onModalChange, pickingProject, workspaceOpen]);

  // A picker cannot outlive the form: its tab can close with the project or agent popup open, and
  // a stale `true` would keep the shell's whole prefix disabled.
  useEffect(() => () => onModalChange(false), [onModalChange]);

  const project =
    draft.projectId === null
      ? undefined
      : projects.find((candidate) => candidate.id === draft.projectId);
  const projectMissing = draft.projectId !== null && project === undefined;
  const projectId = project?.id;
  const settings: ResolvedTaskSettings =
    project === undefined ? config.tasks : taskSettingsFor(config, project.path);
  const agent = draft.agent ?? defaultLaunch(settings, profiles, config.agents);
  const agentProblem = agent ? launchProblem(agent, profiles, config.agents) : undefined;
  const settingsPath = project === undefined ? "tasks" : `projects."${project.path}"`;
  const configuredDisabled =
    configuredProfileProblem(configProblems, settingsPath, settings.profile.value) ??
    configuredDefaultProblem(settings, config.agents);
  const baseRefState = useProjectBaseRefs(loadBaseRefs, projectId);
  const branchNames = useMemo(
    () => [...(baseRefState?.local ?? []), ...(baseRefState?.remote ?? [])],
    [baseRefState],
  );
  const choices = workspaceChoices(branchNames, draft.workspaceKey);
  const workspace: ComposerWorkspace =
    choices.find((choice) => choice.key === draft.workspaceKey) ?? defaultWorkspace(settings);
  const checkoutBranch =
    baseRefState?.status === "loaded" ? (baseRefState.currentBranch ?? "HEAD") : undefined;
  const worktreeBase = draft.baseBranch ?? project?.defaultBaseBranch ?? "";
  const remoteBaseRefs = new Set(baseRefState?.remote ?? []);
  const baseRefChoices =
    worktreeBase === ""
      ? branchNames
      : [worktreeBase, ...branchNames.filter((name) => name !== worktreeBase)];
  const createsWorktree = project !== undefined && workspace.input.type !== "main-worktree";
  const agentChoices = useMemo(
    () => launchOptions(profiles, config.agents),
    [config.agents, profiles],
  );
  const agentByKey = new Map(agentChoices.map((choice) => [launchKey(choice), choice]));
  const titleText = draft.title ?? "";
  const branchText = draft.branchName ?? "";
  const directoryText = draft.worktreeDirectory ?? "";
  const ready = !creating && !projectMissing && agent !== undefined && agentProblem === undefined;

  const focusTitleSoon = () =>
    requestAnimationFrame(() => {
      title.current?.focus();
    });

  const submit = () => {
    if (!ready || agent === undefined) return;
    const directory = directoryText.trim();
    const branchName = branchText.trim();
    let input: CreateTaskInput["workspace"];
    if (project === undefined) input = { type: "scratch" };
    else if (workspace.input.type === "existing-branch")
      input = {
        type: "existing-branch",
        branch: workspace.input.branch,
        ...(directory === "" ? {} : { directory }),
      };
    else if (workspace.input.type === "main-worktree") input = { type: "main-worktree" };
    else
      input = {
        type: "new-branch",
        ...(branchName === "" ? {} : { branch: branchName }),
        ...(worktreeBase === "" ? {} : { baseBranch: worktreeBase }),
        ...(directory === "" ? {} : { directory }),
      };
    onCreate({
      projectId: draft.projectId,
      ...(titleText.trim() === "" ? {} : { title: titleText.trim() }),
      agent: { ...launchChoice(agent), view: "terminal" },
      workspace: input,
    });
  };

  return (
    <div className="task-composer-shell flex flex-auto flex-col justify-center min-h-0 my-0 mx-auto">
      <form
        aria-label="New task"
        aria-busy={creating}
        className="flex flex-col gap-chrome-control min-w-0"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
        onCompositionStart={guard.start}
        onCompositionEnd={guard.end}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // An open context popup owns Escape; the draft behind it must survive.
            if (
              pickingProject ||
              agentOpen ||
              workspaceOpen ||
              branchOpen ||
              event.defaultPrevented
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            // A failed create is no reason to trap the keyboard: closing keeps the draft and its
            // error, so the shell must let the user leave.
            onCancel();
            return;
          }
          if (event.key !== "Enter") return;
          if (guard.isComposition(event)) {
            guard.consume();
            event.preventDefault();
          }
        }}
      >
        <ComposerSurface>
          <div className="flex flex-col gap-chrome-control px-chrome-panel pt-chrome-panel">
            <FormField label="Title (optional)">
              <Input
                ref={title}
                autoFocus
                spellCheck={false}
                value={titleText}
                onChange={(event) => onDraftChange({ ...draft, title: event.target.value })}
              />
            </FormField>
            {project !== undefined && workspace.key === NEW_WORKTREE && (
              <FormField label="Branch name (optional)">
                <Input
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  value={branchText}
                  onChange={(event) => onDraftChange({ ...draft, branchName: event.target.value })}
                />
              </FormField>
            )}
            {createsWorktree && (
              <FormField label="Worktree directory (optional)">
                <Input
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  value={directoryText}
                  onChange={(event) =>
                    onDraftChange({ ...draft, worktreeDirectory: event.target.value })
                  }
                />
              </FormField>
            )}
          </div>

          <div className="flex items-center gap-chrome min-w-0 px-chrome-row pb-chrome-row">
            <div className="flex flex-auto items-center gap-chrome-half min-w-0">
              <Combobox
                items={agentChoices.map(launchKey)}
                value={agent === undefined ? null : launchKey(agent)}
                onOpenChange={setAgentOpen}
                onValueChange={(next) => {
                  if (next === null) return;
                  const choice = agentByKey.get(next);
                  if (choice !== undefined) onDraftChange({ ...draft, agent: choice });
                  focusTitleSoon();
                }}
                autoHighlight
              >
                <ComboboxButton
                  layout="text"
                  aria-label={`Agent ${agent === undefined ? "unavailable" : launchName(agent)}`}
                >
                  <Icon name="agent" size="row" />
                  <span className="min-w-0 truncate">
                    {agent === undefined ? "No agent" : launchName(agent)}
                  </span>
                </ComboboxButton>
                <ComboboxContent align="start">
                  <ComboboxList scrollbar="visible">
                    {(key: string) => {
                      const choice = agentByKey.get(key);
                      if (choice === undefined) return null;
                      return (
                        <ComboboxItem key={key} value={key}>
                          <span className="min-w-0 flex-1 truncate">{launchName(choice)}</span>
                        </ComboboxItem>
                      );
                    }}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
              {draft.prompt.trim() !== "" && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={creating}
                  onClick={() => onDraftChange({ ...draft, surface: "chat" })}
                >
                  Back to Chat
                </Button>
              )}
            </div>
            <div className="flex flex-none items-center ml-auto">
              <Button
                type="submit"
                size="icon-sm"
                aria-label={creating ? "Creating task" : "Create task"}
                disabled={!ready}
              >
                <Icon name="up" />
              </Button>
            </div>
          </div>
        </ComposerSurface>

        <div className="task-composer-context flex flex-nowrap items-center gap-chrome-tight min-w-0 overflow-hidden text-muted-foreground text-chrome leading-chrome-line">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            layout="text"
            aria-label={`Project ${
              project?.name ?? (projectMissing ? "unavailable" : "No project")
            }`}
            aria-haspopup="dialog"
            onClick={() => setPickingProject(true)}
          >
            <Icon
              name={project === undefined && !projectMissing ? "no-project" : "project"}
              size="row"
            />
            <span className="min-w-0 truncate">
              {project?.name ?? (projectMissing ? "Project unavailable" : "No project")}
            </span>
          </Button>
          {project !== undefined && (
            <>
              <span className="flex-none text-faint" aria-hidden="true">
                /
              </span>
              <Combobox
                items={choices.map((choice) => choice.key)}
                value={workspace.key}
                onOpenChange={setWorkspaceOpen}
                onValueChange={(next) => {
                  const choice = choices.find((candidate) => candidate.key === next);
                  if (choice === undefined) return;
                  onDraftChange({
                    ...draft,
                    workspaceKey: choice.key,
                    baseBranch:
                      choice.input.type === "new-branch"
                        ? (draft.baseBranch ?? project.defaultBaseBranch)
                        : draft.baseBranch,
                  });
                  setBranchOpen(false);
                  focusTitleSoon();
                }}
                autoHighlight
              >
                <ComboboxButton
                  layout="text"
                  chevron={false}
                  aria-label={`Workspace ${workspace.label}`}
                >
                  <Icon name={workspace.key === NEW_WORKTREE ? "add" : "project"} size="row" />
                  <span className="min-w-0 truncate">{workspace.label}</span>
                </ComboboxButton>
                <ComboboxContent align="start">
                  <ComboboxList scrollbar="visible">
                    {(key: string) => {
                      const choice = choices.find((candidate) => candidate.key === key);
                      if (choice === undefined) return null;
                      return (
                        <ComboboxItem key={key} value={key}>
                          <span className="min-w-0 flex-1 truncate">{choice.label}</span>
                        </ComboboxItem>
                      );
                    }}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
              {workspace.key === NEW_WORKTREE ? (
                <>
                  <span className="flex-none text-faint" aria-hidden="true">
                    /
                  </span>
                  <BranchControl
                    names={baseRefChoices}
                    remote={remoteBaseRefs}
                    status={baseRefState?.status ?? "loading"}
                    error={baseRefState?.error}
                    value={worktreeBase}
                    onChange={(branch) => {
                      onDraftChange({ ...draft, baseBranch: branch });
                      focusTitleSoon();
                    }}
                    onOpenChange={setBranchOpen}
                  />
                </>
              ) : checkoutBranch !== undefined ? (
                <>
                  <span className="flex-none text-faint" aria-hidden="true">
                    /
                  </span>
                  <span className="task-composer-branch inline-flex items-center gap-chrome min-w-0 text-faint wrap-anywhere">
                    <Icon name="branch" size="row" />
                    <span className="min-w-0 truncate">{checkoutBranch}</span>
                  </span>
                </>
              ) : null}
            </>
          )}
        </div>

        {projectMissing && !pickingProject && (
          <p className="m-0 text-status-error text-chrome leading-chrome-line" role="alert">
            The selected project is no longer available. Choose another project or No project.
          </p>
        )}

        {baseRefState?.status === "failed" &&
          baseRefState.error !== undefined &&
          failure === undefined && (
            <p className="m-0 text-status-error text-chrome leading-chrome-line" role="alert">
              {baseRefState.error}
            </p>
          )}

        {configuredDisabled !== undefined && !agentOpen && (
          <p className="m-0 text-faint text-chrome leading-chrome-line">{configuredDisabled}</p>
        )}
        {agentProblem !== undefined && !agentOpen && (
          <p className="m-0 text-status-error text-chrome leading-chrome-line" role="alert">
            {agentProblem}
          </p>
        )}
        {failure !== undefined && (
          <p className="m-0 text-status-error text-chrome leading-chrome-line" role="alert">
            {failure}
          </p>
        )}
      </form>

      {pickingProject && (
        <ProjectChoiceDialog
          projects={projects}
          projectRecency={projectRecency}
          onChoose={(chosenId) => {
            onDraftChange({
              ...draft,
              projectId: chosenId,
              baseBranch: draft.projectId === chosenId ? draft.baseBranch : undefined,
              workspaceKey: draft.projectId === chosenId ? draft.workspaceKey : undefined,
            });
            setPickingProject(false);
          }}
          onSetPinned={onSetPinned}
          onClose={() => setPickingProject(false)}
          finalFocus={() => title.current}
        />
      )}
    </div>
  );
}
