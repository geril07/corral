import {
  taskSettingsFor,
  type AgentAvailability,
  type AgentKind,
  type ClientConfig,
  type ConfigProblem,
  type LaunchProfile,
  type ResolvedTaskSettings,
} from "@corral/protocol/config";
import type { ChatAttachmentRef } from "@corral/protocol/chat";
import type { CreateTaskInput, Project, ProjectBaseRefs } from "@corral/protocol/rpc";
import { useEffect, useRef, useState } from "react";
import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import {
  Button,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  ComposerSurface,
  Hint,
  Icon,
  IconButton,
  Input,
  ModelPickerButton,
  Textarea,
} from "../../common/ui/index.ts";
import { ComposerAttachmentChip } from "../chat/index.ts";
import { ProjectChoiceDialog } from "../projects/index.ts";
import {
  AgentLaunchPicker,
  CHAT_SUPPORT_CHECK_FAILED,
  CHAT_SUPPORT_CHECK_PENDING,
  ChatSupportNotice,
  chatSupportFor,
  defaultLaunch,
  launchChoice,
  launchModelLabel,
  launchName,
  launchProblem,
  type LaunchSelection,
} from "../sessions/index.ts";
import { defaultWorkspace } from "./new-task-defaults.ts";
import { configuredDefaultProblem, configuredProfileProblem } from "./configured-problem.ts";
import { BranchControl, useProjectBaseRefs } from "./project-base-refs.tsx";
import type { TaskComposerDraft } from "./task-composer-draft.ts";

/** The two ways a project draft can run: the checkout it starts on, or a fresh worktree. */
const COMPOSER_WORKSPACES: readonly {
  key: string;
  label: string;
}[] = [
  { key: "main-tree", label: "Current checkout" },
  { key: "new-worktree", label: "New worktree" },
];

const WORKTREE = "new-worktree";

export interface TaskComposerProps {
  /** The client-only draft id; staged uploads use it as their token. */
  draftId: string;
  /** Whether the server advertises `tasks.attachments.v1`. */
  attachmentsSupported: boolean;
  /** Uploads one file before a session exists; the ref is what create names. */
  uploadAttachment: (draftId: string, file: File) => Promise<ChatAttachmentRef>;
  projects: readonly Project[];
  projectRecency: ReadonlyMap<string | null, number>;
  config: ClientConfig;
  /** The config file's own problems; a refused profile cannot reach resolved settings. */
  configProblems: readonly ConfigProblem[];
  profiles: readonly LaunchProfile[];
  chatDrivers: readonly AgentKind[];
  capabilitiesReady: boolean;
  /** The latest `chat.capabilities` question failed; the config's build fact may still answer. */
  capabilitiesFailed: boolean;
  onRetryCapabilities: () => void;
  /** What the host says each agent can be; support stays unknown without an entry. */
  agentAvailability: readonly AgentAvailability[];
  draft: TaskComposerDraft;
  onDraftChange: (draft: TaskComposerDraft) => void;
  onCreate: (input: CreateTaskInput) => void;
  onCancel: () => void;
  /** Pins a project from the picker the project name opens. */
  onSetPinned: (id: string, pinned: boolean) => Promise<void>;
  /** Base refs a new worktree can start from and the main tree's checkout, re-read per project. */
  loadBaseRefs: (projectId: string, signal: AbortSignal) => Promise<ProjectBaseRefs>;
  /** Increments whenever the shell wants the prompt to take the keyboard. */
  focusRequest: number;
  onModalChange: (open: boolean) => void;
  creating: boolean;
  failure: string | undefined;
}

/**
 * The production task composer: prompt first, then one internal row with attach, instance/model
 * and reasoning on the left and send on the right. Below it one context row names the project,
 * the workspace and its branch. It creates nothing until Send, so a draft costs no agent turn.
 * Attachments are not in the server contract yet.
 */
export function TaskComposer({
  draftId,
  attachmentsSupported,
  uploadAttachment,
  projects,
  projectRecency,
  config,
  configProblems,
  profiles,
  chatDrivers,
  capabilitiesReady,
  capabilitiesFailed,
  onRetryCapabilities,
  agentAvailability,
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
}: TaskComposerProps) {
  const prompt = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const previewUrls = useRef(new Set<string>());
  const [pendingAttachments, setPendingAttachments] = useState<
    readonly { ref: ChatAttachmentRef; previewUrl: string | undefined }[]
  >([]);
  const [uploading, setUploading] = useState(0);
  const [uploadFailure, setUploadFailure] = useState<string>();
  const agentAnchor = useRef<HTMLButtonElement>(null);
  const [pickingAgent, setPickingAgent] = useState(false);
  const [pickingReasoning, setPickingReasoning] = useState(false);
  const [pickingProject, setPickingProject] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const guard = useEnterGuard();

  useEffect(() => {
    if (focusRequest === 0) return;
    prompt.current?.focus();
  }, [focusRequest]);

  useEffect(
    () => () => {
      for (const url of previewUrls.current) URL.revokeObjectURL(url);
      previewUrls.current.clear();
    },
    [],
  );

  useEffect(() => {
    onModalChange(pickingAgent || pickingProject);
  }, [onModalChange, pickingAgent, pickingProject]);

  // A picker cannot outlive the composer: the draft's tab can close with the project or agent
  // popup open, and a stale `true` would keep the shell's whole prefix disabled.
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
  const agentProblem = agent
    ? launchProblem(agent, profiles, config.agents, config.acpAgents)
    : undefined;
  const settingsPath = project === undefined ? "tasks" : `projects."${project.path}"`;
  const configuredDisabled =
    configuredProfileProblem(configProblems, settingsPath, settings.profile.value) ??
    configuredDefaultProblem(settings, config.agents);
  // This surface already resolved to Chat. The project's default can change while the draft is open.
  // The detailed capabilities answer is authoritative when it exists; before that (or after a
  // failed check) the config snapshot's build fact still confirms support, and an unlisted agent
  // stays unknown rather than falling back to the terminal.
  const support = chatSupportFor(agent?.kind, chatDrivers, agentAvailability, capabilitiesReady);
  // This composer only creates structured chat. A PTY-only agent is refused in place rather than
  // silently downgraded to a terminal task; terminal creation has its own surface.
  const chatUnsupported = agent !== undefined && support === "unsupported";
  const chatUnknown = agent !== undefined && support === "unknown";
  // This surface is structured chat; an unsupported or unknown agent disables create instead of
  // changing the view.
  const view = "chat" as const;
  const canAttach = attachmentsSupported && view === "chat";
  const baseRefState = useProjectBaseRefs(loadBaseRefs, projectId);
  const workspace =
    COMPOSER_WORKSPACES.find((choice) => choice.key === draft.workspaceKey) ??
    workspaceFromSettings(settings);
  // `Current checkout` is the main tree's checked-out branch, read with the base refs; the base a
  // new worktree starts from is a separate value, so choosing one never changes the read-only row.
  const checkoutBranch =
    baseRefState?.status === "loaded" ? (baseRefState.currentBranch ?? "HEAD") : undefined;
  const worktreeBase = draft.baseBranch ?? project?.defaultBaseBranch ?? "";
  const remoteBaseRefs = new Set(baseRefState?.remote ?? []);
  const baseRefNames = [...(baseRefState?.local ?? []), ...(baseRefState?.remote ?? [])];
  // The current base is the first row, so opening the picker and pressing Enter confirms it. A
  // remote-only or since-unlisted base stays selectable and is what the create sends.
  const baseRefChoices =
    worktreeBase === ""
      ? baseRefNames
      : [worktreeBase, ...baseRefNames.filter((name) => name !== worktreeBase)];

  // The pickers restore focus to their triggers after a popup closes; hand it back to the prompt
  // afterwards, so a project/workspace/branch switch keeps typing where the user left it.
  const focusPromptSoon = () =>
    requestAnimationFrame(() => {
      prompt.current?.focus();
    });

  const addFiles = async (files: Iterable<File>) => {
    if (!canAttach) return;
    const list = [...files].filter((file) => file.size > 0);
    if (list.length === 0) return;
    setUploadFailure(undefined);
    setUploading((count) => count + list.length);
    await Promise.all(
      list.map(async (file) => {
        const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
        try {
          const ref = await uploadAttachment(draftId, file);
          if (previewUrl !== undefined) previewUrls.current.add(previewUrl);
          setPendingAttachments((current) => [...current, { ref, previewUrl }]);
        } catch (error) {
          if (previewUrl !== undefined) URL.revokeObjectURL(previewUrl);
          setUploadFailure(error instanceof Error ? error.message : String(error));
        } finally {
          setUploading((count) => Math.max(0, count - 1));
        }
      }),
    );
  };

  const removePendingAttachment = (index: number) => {
    setPendingAttachments((current) => {
      const removed = current[index];
      if (removed?.previewUrl !== undefined) {
        URL.revokeObjectURL(removed.previewUrl);
        previewUrls.current.delete(removed.previewUrl);
      }
      return current.filter((_, candidate) => candidate !== index);
    });
  };

  const promptText = draft.prompt.trim();
  const ready =
    !creating &&
    !projectMissing &&
    uploading === 0 &&
    (promptText !== "" || pendingAttachments.length > 0) &&
    (pendingAttachments.length === 0 ||
      (attachmentsSupported && agent !== undefined && view === "chat")) &&
    (agent === undefined || (agentProblem === undefined && !chatUnknown && !chatUnsupported));

  const submit = () => {
    if (!ready || projectMissing) return;
    onCreate({
      projectId: draft.projectId,
      ...(promptText === "" ? {} : { prompt: promptText }),
      ...(pendingAttachments.length === 0
        ? {}
        : { attachmentIds: pendingAttachments.map((attachment) => attachment.ref.id) }),
      ...(agent === undefined
        ? {}
        : {
            agent: { ...launchChoice(agent), view: "chat" },
          }),
      workspace:
        draft.projectId === null
          ? { type: "scratch" }
          : workspace.key !== WORKTREE
            ? { type: "main-worktree" }
            : worktreeBase === ""
              ? { type: "new-branch" }
              : { type: "new-branch", baseBranch: worktreeBase },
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
        onDragOver={(event) => {
          if (canAttach && event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
          }
        }}
        onDrop={(event) => {
          if (!canAttach || event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          void addFiles(event.dataTransfer.files);
        }}
        onCompositionStart={guard.start}
        onCompositionEnd={guard.end}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            // An open context popup owns Escape; the draft behind it must survive.
            if (
              pickingAgent ||
              pickingProject ||
              workspaceOpen ||
              (workspace.key === WORKTREE && branchOpen) ||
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
          if (event.key !== "Enter") {
            guard.noteKey(event.key);
            return;
          }
          if (guard.isComposition(event)) {
            guard.consume();
            event.preventDefault();
          }
        }}
      >
        <ComposerSurface>
          {pendingAttachments.length > 0 && (
            <div
              role="group"
              aria-label="Attached files"
              className="flex flex-wrap gap-1.5 px-2 pt-2"
            >
              {pendingAttachments.map((attachment, index) => (
                <ComposerAttachmentChip
                  key={attachment.ref.id}
                  attachment={attachment.ref}
                  previewUrl={attachment.previewUrl}
                  onRemove={() => removePendingAttachment(index)}
                />
              ))}
            </div>
          )}
          <Textarea
            frame="composer"
            layout="prompt"
            ref={prompt}
            aria-label="Prompt"
            placeholder="What should the agent do?"
            rows={4}
            autoFocus
            spellCheck={false}
            value={draft.prompt}
            onChange={(event) => onDraftChange({ ...draft, prompt: event.target.value })}
            onPaste={(event) => {
              if (!canAttach) return;
              const files = event.clipboardData.files;
              if (files.length === 0) return;
              event.preventDefault();
              void addFiles(files);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              if (guard.isComposition(event)) {
                guard.consume();
                event.preventDefault();
                return;
              }
              if (event.shiftKey) return;
              event.preventDefault();
              submit();
            }}
          />
          <div className="flex items-center gap-chrome min-w-0 px-chrome-row pb-chrome-row">
            <div className="flex flex-auto items-center gap-chrome-half min-w-0">
              {canAttach ? (
                <>
                  <Input
                    ref={fileInput}
                    type="file"
                    multiple
                    hidden
                    tabIndex={-1}
                    aria-hidden="true"
                    onChange={(event) => {
                      const files = event.target.files;
                      if (files !== null && files.length > 0) void addFiles(files);
                      event.target.value = "";
                    }}
                  />
                  <IconButton
                    label="Attach files"
                    icon="attach"
                    size="icon-sm"
                    disabled={creating || uploading > 0}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => fileInput.current?.click()}
                  />
                </>
              ) : attachmentsSupported ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Attach files"
                  aria-disabled="true"
                >
                  <Icon name="add" />
                </Button>
              ) : (
                <Hint content="The server does not support task attachments.">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Attach files"
                    aria-disabled="true"
                  >
                    <Icon name="add" />
                  </Button>
                </Hint>
              )}
              {agent !== undefined ? (
                <ModelPickerButton
                  ref={agentAnchor}
                  kind={agent.kind}
                  label={[launchName(agent), launchModelLabel(agent, view === "chat")]
                    .filter(Boolean)
                    .join(" · ")}
                  aria-label={`Agent ${[launchName(agent), launchModelLabel(agent, view === "chat")].filter(Boolean).join(" · ")}`}
                  onClick={() => {
                    setPickingReasoning(false);
                    setPickingAgent(true);
                  }}
                />
              ) : (
                <Hint content="Every agent is disabled in the config file, so this task starts no agent.">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="No agent available"
                    aria-disabled="true"
                  >
                    No agent
                  </Button>
                </Hint>
              )}
              <Hint
                content={
                  view === "chat"
                    ? undefined
                    : "Thinking or a variant cannot be selected before launch for this agent."
                }
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={
                    view === "chat" && agent?.thinking
                      ? `${agent.kind === "opencode" ? "Variant" : "Reasoning"} ${launchThinkingLabel(agent)}`
                      : agent?.kind === "opencode"
                        ? "Variant"
                        : "Reasoning"
                  }
                  aria-disabled={view !== "chat"}
                  onClick={() => {
                    if (view !== "chat") return;
                    setPickingReasoning(true);
                    setPickingAgent(true);
                  }}
                >
                  {(view === "chat" ? launchThinkingLabel(agent) : undefined) ??
                    (agent?.kind === "opencode" ? "Variant" : "Reasoning")}
                </Button>
              </Hint>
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
                items={COMPOSER_WORKSPACES.map((choice) => choice.key)}
                value={workspace.key}
                onOpenChange={setWorkspaceOpen}
                onValueChange={(next) => {
                  if (next === null || !COMPOSER_WORKSPACES.some((choice) => choice.key === next))
                    return;
                  onDraftChange({
                    ...draft,
                    workspaceKey: next,
                    baseBranch:
                      next === WORKTREE
                        ? (draft.baseBranch ?? project.defaultBaseBranch)
                        : draft.baseBranch,
                  });
                  setBranchOpen(false);
                  focusPromptSoon();
                }}
                autoHighlight
              >
                <ComboboxButton
                  layout="text"
                  chevron={false}
                  aria-label={`Workspace ${workspace.label}`}
                >
                  <Icon name={workspace.key === WORKTREE ? "add" : "project"} size="row" />
                  <span className="min-w-0 truncate">{workspace.label}</span>
                </ComboboxButton>
                <ComboboxContent align="start">
                  <ComboboxList scrollbar="visible">
                    {(key: string) => {
                      const choice = COMPOSER_WORKSPACES.find((candidate) => candidate.key === key);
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
              {(workspace.key === WORKTREE || checkoutBranch !== undefined) && (
                <span className="flex-none text-faint" aria-hidden="true">
                  /
                </span>
              )}
              {workspace.key === WORKTREE ? (
                <BranchControl
                  names={baseRefChoices}
                  remote={remoteBaseRefs}
                  status={baseRefState?.status ?? "loading"}
                  error={baseRefState?.error}
                  value={worktreeBase}
                  onChange={(branch) => {
                    onDraftChange({ ...draft, baseBranch: branch });
                    focusPromptSoon();
                  }}
                  onOpenChange={setBranchOpen}
                />
              ) : checkoutBranch !== undefined ? (
                <span className="task-composer-branch inline-flex items-center gap-chrome min-w-0 text-faint wrap-anywhere">
                  <Icon name="branch" size="row" />
                  <span className="min-w-0 truncate">{checkoutBranch}</span>
                </span>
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

        {configuredDisabled !== undefined && !pickingAgent && (
          <p className="m-0 text-faint text-chrome leading-chrome-line">{configuredDisabled}</p>
        )}
        {agentProblem !== undefined && !pickingAgent && (
          <p className="m-0 text-status-error text-chrome leading-chrome-line" role="alert">
            {agentProblem}
          </p>
        )}
        {chatUnsupported && !pickingAgent && agentProblem === undefined && (
          <p className="m-0 text-faint text-chrome leading-chrome-line" role="alert">
            This agent has no structured chat driver.
          </p>
        )}
        {chatUnknown && !pickingAgent && (
          <p className="m-0 text-faint text-chrome leading-chrome-line">
            {capabilitiesFailed ? CHAT_SUPPORT_CHECK_FAILED : CHAT_SUPPORT_CHECK_PENDING}
          </p>
        )}
        {(uploadFailure ?? failure) !== undefined && (
          <p className="m-0 text-status-error text-chrome leading-chrome-line" role="alert">
            {uploadFailure ?? failure}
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
            });
            setPickingProject(false);
          }}
          onSetPinned={onSetPinned}
          onClose={() => setPickingProject(false)}
          finalFocus={() => prompt.current}
        />
      )}

      {pickingAgent && agent !== undefined && (
        <AgentLaunchPicker
          title="Agent and model"
          context={draft.projectId === null ? {} : { projectId: draft.projectId }}
          anchor={agentAnchor}
          restoreFocus="composer"
          profiles={profiles}
          agents={config.agents}
          acpAgents={config.acpAgents}
          selection={agent}
          thinkingEnabled={view === "chat"}
          focus={pickingReasoning ? "thinking" : "search"}
          excludedKinds={agentAvailability
            .filter((availability) => !availability.chatDriver)
            .map((availability) => availability.kind)}
          defaultSelection={defaultLaunch(settings, profiles, config.agents)}
          onChange={(next) => onDraftChange({ ...draft, agent: next })}
          onCommit={(target) => {
            if (launchProblem(target, profiles, config.agents, config.acpAgents) === undefined)
              setPickingAgent(false);
          }}
          onClose={() => setPickingAgent(false)}
          error={agentProblem}
          blocked={
            agentProblem !== undefined ||
            launchProblem({ ...agent, model: "" }, profiles, config.agents, config.acpAgents) !==
              undefined
          }
          footer={
            chatUnknown ? (
              <ChatSupportNotice
                support={support}
                failed={capabilitiesFailed}
                onRetry={onRetryCapabilities}
              />
            ) : undefined
          }
        />
      )}
    </div>
  );
}

function launchThinkingLabel(agent: LaunchSelection | undefined): string | undefined {
  const thinking = agent?.thinking;
  if (thinking === undefined) return undefined;
  if (thinking.level !== undefined) return thinking.level;
  if (thinking.variant !== undefined)
    return thinking.variant.kind === "default" ? "Default" : thinking.variant.name;
  return undefined;
}

function workspaceFromSettings(settings: ResolvedTaskSettings) {
  return COMPOSER_WORKSPACES.find((choice) => choice.key === draftWorkspaceKey(settings))!;
}

function draftWorkspaceKey(settings: ResolvedTaskSettings): string {
  return defaultWorkspace(settings).key === WORKTREE ? WORKTREE : "main-tree";
}
