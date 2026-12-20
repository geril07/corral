import type { ChatAttachmentUploadOptions } from "@corral/client/chat-attachments";
import { describeChatError } from "@corral/client/rpc-errors";
import { COMPOSER_INLINE_ATTACHMENTS } from "@corral/protocol/composer-context";
import {
  type AgentAvailability,
  type AgentKind,
  type LaunchProfile,
} from "@corral/protocol/config";
import type { ChatAttachmentRef } from "@corral/protocol/chat";
import type { CreateTaskInput, FileSearchScope } from "@corral/protocol/rpc";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useCorralClient } from "../connection/index.ts";
import { useComposerCatalogAutocomplete } from "../../common/composer-autocomplete.tsx";
import { useServerFeatures } from "../../common/hooks/use-server-features.ts";
import {
  Button,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  ComposerSurface,
  DropdownMenu,
  DropdownMenuButton,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  Hint,
  Icon,
  IconButton,
  Input,
  ModelPickerButton,
  PromptEditor,
  Spinner,
  toast,
  type ModelPickerHandle,
  type PromptEditorHandle,
} from "../../common/ui/index.ts";
import type { ModelContext } from "@corral/protocol/models";
import {
  DEFAULT_LEVEL_KEY,
  thinkingLevelLabel,
  variantChoiceKey,
  variantChoiceLabel,
  variantChoiceOf,
  variantPickerKeys,
} from "../../common/chat-variants.ts";
import { thinkingLabel } from "../../common/thinking-label.ts";
import {
  useCommandsCatalog,
  useDriverCapabilities,
  useModelCatalog,
  useModelMenu,
  useModelPreferences,
} from "../settings/index.ts";
import {
  ComposerAttachments,
  rewriteAttachmentContextIdsForSend,
  useInlineAttachments,
  type PendingAttachment,
} from "../chat/index.ts";
import { ProjectChoiceDialog } from "../projects/index.ts";
import {
  AgentLaunchPicker,
  CHAT_SUPPORT_CHECK_FAILED,
  CHAT_SUPPORT_CHECK_PENDING,
  ChatSupportNotice,
  chatSupportFor,
  defaultLaunch,
  launchCatalogRow,
  launchChoice,
  launchModel,
  launchModelLabel,
  launchModelRef,
  launchModelTarget,
  launchName,
  launchProblem,
  launchScope,
  launchThinkingPreference,
  projectLaunchConfigured,
  reconcileRememberedLaunch,
  resolveNewTaskLaunch,
  thinkingControlFor,
  type LaunchSelection,
  type LaunchThinking,
} from "../sessions/index.ts";
import { NEW_WORKTREE } from "./new-task-defaults.ts";
import { BranchControl } from "./project-base-refs.tsx";
import { useTaskComposerContext, type ComposerContextProps } from "./use-task-composer-context.ts";
import type { TaskComposerDraft } from "./task-composer-draft.ts";

const EMPTY_MODEL_MEMORY = { loaded: false, memory: null, revision: 0 } as const;
const EMPTY_SKILL_NAMES: ReadonlySet<string> = new Set();
const NOOP_SUBSCRIBE = () => () => {};
const NO_MODEL_MEMORY = () => EMPTY_MODEL_MEMORY;

export interface TaskComposerProps extends ComposerContextProps {
  /** The client-only draft id; staged uploads use it as their token. */
  draftId: string;
  /** Whether the server advertises `tasks.attachments.v1`. */
  attachmentsSupported: boolean;
  /** Uploads one file before a session exists; the ref is what create names. */
  uploadAttachment: (
    draftId: string,
    file: File,
    options?: ChatAttachmentUploadOptions,
  ) => Promise<ChatAttachmentRef>;
  projectRecency: ReadonlyMap<string | null, number>;
  profiles: readonly LaunchProfile[];
  chatDrivers: readonly AgentKind[];
  capabilitiesReady: boolean;
  /** The latest `chat.capabilities` question failed; the config's build fact may still answer. */
  capabilitiesFailed: boolean;
  onRetryCapabilities: () => void;
  /** What the host says each agent can be; support stays unknown without an entry. */
  agentAvailability: readonly AgentAvailability[];
  onDraftChange: (draft: TaskComposerDraft) => void;
  onCreate: (input: CreateTaskInput) => void;
  onCancel: () => void;
  /** Pins a project from the picker the project name opens. */
  onSetPinned: (id: string, pinned: boolean) => Promise<void>;
  creating: boolean;
  failure: string | undefined;
  /** Active enabled user-invocable skill names recognized as `$skill` chips. */
  skills?: ReadonlySet<string> | undefined;
}

/**
 * The production task composer: prompt first, then one internal row with attach, instance/model
 * and reasoning on the left and send on the right. Below it one context row names the project,
 * the workspace and its branch. It creates nothing until Send, so a draft costs no agent turn.
 * Attachments are not in the server contract yet.
 */
export function TaskComposer(props: TaskComposerProps) {
  const {
    draftId,
    attachmentsSupported,
    uploadAttachment,
    projects,
    projectRecency,
    config,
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
    creating,
    failure,
    skills,
  } = props;
  const client = useCorralClient();
  const serverFeatures = useServerFeatures(client);
  const inlineAttachmentsEnabled = serverFeatures?.includes(COMPOSER_INLINE_ATTACHMENTS) === true;
  const modelMemory = useSyncExternalStore(
    client.modelMemory?.subscribe ?? NOOP_SUBSCRIBE,
    client.modelMemory ? () => client.modelMemory.getSnapshot() : NO_MODEL_MEMORY,
  );
  const prompt = useRef<PromptEditorHandle>(null);
  const fileSearchScope = useMemo<FileSearchScope | null>(
    () => (draft.projectId === null ? null : { projectId: draft.projectId }),
    [draft.projectId],
  );
  const fileInput = useRef<HTMLInputElement>(null);
  const previewUrls = useRef(new Set<string>());
  const [pendingAttachments, setPendingAttachmentsState] = useState<PendingAttachment[]>([]);
  const pendingRef = useRef<PendingAttachment[]>([]);
  const activeUploadsRef = useRef(new Map<string, Promise<PendingAttachment | undefined>>());
  const [waitingToCreate, setWaitingToCreate] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const setPendingAttachments = (
    update: PendingAttachment[] | ((current: PendingAttachment[]) => PendingAttachment[]),
  ) => {
    const next = typeof update === "function" ? update(pendingRef.current) : update;
    pendingRef.current = next;
    setPendingAttachmentsState(next);
  };
  const agentAnchor = useRef<HTMLButtonElement>(null);
  const agentPicker = useRef<ModelPickerHandle>(null);
  const {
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
    baseRefStatus,
    baseRefError,
    picker,
    onPickerChange,
    focusSoon,
  } = useTaskComposerContext(props, prompt);
  const pickingProject = picker === "project";
  const pickingAgent = picker === "agent";
  useEffect(
    () => () => {
      for (const url of previewUrls.current) URL.revokeObjectURL(url);
      previewUrls.current.clear();
    },
    [],
  );

  const resolvedDefaultAgent =
    draft.agent ??
    resolveNewTaskLaunch({
      settings,
      projectTemplate: project,
      profiles,
      agents: config.agents,
      acpAgents: config.acpAgents,
      memory: modelMemory.memory,
    });
  const usingRememberedDefault =
    draft.agent === undefined &&
    resolvedDefaultAgent !== undefined &&
    resolvedDefaultAgent.expectedModel !== undefined &&
    modelMemory.memory !== null &&
    !projectLaunchConfigured(settings, project);
  const agent = resolvedDefaultAgent;
  const agentProblem = agent
    ? launchProblem(agent, profiles, config.agents, config.acpAgents)
    : undefined;
  const driverCaps = useDriverCapabilities(client, agent?.kind);
  const slashCommandsEnabled = agent !== undefined && driverCaps?.slashCommands !== false;
  const skillsEnabled = agent !== undefined && driverCaps?.skills === true;
  const commandsCatalog = useCommandsCatalog(
    client,
    {
      scope: agent ? launchScope(agent) : { kind: "pi", profileId: null },
      context: draft.projectId === null ? {} : { projectId: draft.projectId },
      ...(agent?.profile?.revision === undefined
        ? {}
        : { expectedProfileRevision: agent.profile.revision }),
      ...(agent?.acpAgent?.id === undefined ? {} : { acpAgentId: agent.acpAgent.id }),
    },
    agent !== undefined && (slashCommandsEnabled || skillsEnabled),
  );
  const activeSkillNames = useMemo<ReadonlySet<string>>(
    () =>
      skills ??
      (!skillsEnabled || commandsCatalog.skills.length === 0
        ? EMPTY_SKILL_NAMES
        : new Set(commandsCatalog.skills.map((skill) => skill.name))),
    [commandsCatalog.skills, skills, skillsEnabled],
  );
  const catalogResetKey = `${agent?.kind ?? "none"}:${agent?.profile?.id ?? ""}:${agent?.profile?.revision ?? ""}:${agent?.acpAgent?.id ?? ""}:${draft.projectId ?? ""}`;
  const autocomplete = useComposerCatalogAutocomplete({
    client,
    fileScope: fileSearchScope,
    editorRef: prompt,
    commands: slashCommandsEnabled ? commandsCatalog.commands : undefined,
    skills: skillsEnabled ? commandsCatalog.skills : undefined,
    slashCommandsEnabled,
    skillsEnabled,
    catalogResetKey,
  });
  // This surface already resolved to Chat. The project's default can change while the draft is open.
  // The detailed capabilities answer is authoritative when it exists; before that (or after a
  // failed check) the config snapshot's build fact still confirms support, and an unlisted agent
  // stays unknown rather than falling back to the terminal.
  const support = chatSupportFor(agent?.kind, chatDrivers, agentAvailability, capabilitiesReady);
  // This composer only creates structured chat. A PTY-only agent is refused in place rather than
  // silently downgraded to a terminal task; terminal creation has its own surface.
  const chatUnsupported = agent !== undefined && support === "unsupported";
  const chatUnknown = agent !== undefined && support === "unknown";
  const canAttach = attachmentsSupported;
  const uploadEntry = (entry: PendingAttachment): Promise<PendingAttachment | undefined> => {
    const { localId, sourceFile } = entry;
    const existing = activeUploadsRef.current.get(localId);
    if (existing !== undefined) return existing;
    if (!canAttach || sourceFile === undefined) return Promise.resolve(undefined);
    const updateEntry = (transform: (item: PendingAttachment) => PendingAttachment) => {
      setPendingAttachments((current) =>
        current.map((item) => (item.localId === localId ? transform(item) : item)),
      );
    };
    const pending: PendingAttachment = {
      ...entry,
      status: "pending",
      progress: undefined,
      error: undefined,
    };
    updateEntry(() => pending);
    const promise = (async (): Promise<PendingAttachment | undefined> => {
      try {
        const attachment = await uploadAttachment(draftId, sourceFile, {
          onProgress: (fraction) => {
            if (!activeUploadsRef.current.has(localId)) return;
            const clamped = Math.min(1, Math.max(0, fraction));
            updateEntry((item) =>
              item.status === "pending" ? { ...item, progress: clamped } : item,
            );
          },
        });
        if (!activeUploadsRef.current.has(localId)) return undefined;
        const done: PendingAttachment = {
          ...pending,
          status: "ready",
          progress: undefined,
          attachment,
        };
        updateEntry(() => done);
        return done;
      } catch (error) {
        if (!activeUploadsRef.current.has(localId)) return undefined;
        const described = describeChatError(error, {
          operation: "upload file",
          subject: entry.fileName,
        });
        const failed: PendingAttachment = {
          ...pending,
          status: "failed",
          progress: undefined,
          error: described,
        };
        updateEntry(() => failed);
        return failed;
      } finally {
        activeUploadsRef.current.delete(localId);
      }
    })();
    activeUploadsRef.current.set(localId, promise);
    return promise;
  };

  const removePendingEntry = (entry: PendingAttachment) => {
    activeUploadsRef.current.delete(entry.localId);
    if (entry.previewUrl !== undefined) {
      URL.revokeObjectURL(entry.previewUrl);
      previewUrls.current.delete(entry.previewUrl);
    }
    setPendingAttachments((current) => current.filter((item) => item.localId !== entry.localId));
  };

  const inlineAttachments = useInlineAttachments({
    enabled: inlineAttachmentsEnabled,
    draft: draft.prompt,
    editorRef: prompt,
    pendingAttachments,
    setPendingAttachments,
    getLiveAttachments: () => pendingRef.current,
    onDraftChange: (text) => onDraftChange({ ...draft, prompt: text }),
    onRetry: (entry) => {
      if (entry.sourceFile !== undefined) void uploadEntry(entry);
      else fileInput.current?.click();
    },
    onChooseFile: () => fileInput.current?.click(),
    onRemoveEntry: removePendingEntry,
    onRestoreEntry: (entry) => {
      if (entry.status === "pending" && entry.sourceFile !== undefined) {
        void uploadEntry(entry);
      }
    },
  });

  const addFiles = (files: Iterable<File>) => {
    if (!canAttach) return;
    const added: PendingAttachment[] = [];
    for (const file of files) {
      if (file.size === 0) continue;
      const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
      if (previewUrl !== undefined) previewUrls.current.add(previewUrl);
      added.push({
        localId: crypto.randomUUID(),
        fileName: file.name,
        mimeType: file.type,
        byteSize: file.size,
        progress: undefined,
        sourceFile: file,
        previewUrl,
        status: "pending",
      });
    }
    if (added.length === 0) return;
    setPendingAttachments((current) => [...current, ...added]);
    for (const entry of added) void uploadEntry(entry);
    inlineAttachments.insertForNewEntries(added);
  };

  const rememberLaunchSelection = (
    next: LaunchSelection,
    reason: "instance" | "model" | "level" | "model-level",
  ) => {
    const target =
      reason === "model" || reason === "model-level" ? launchModelTarget(next) : undefined;
    const thinking =
      next.thinking !== undefined && next.thinking.remembered !== true
        ? launchThinkingPreference(next, next.thinking)
        : (reason === "level" || reason === "model-level") && next.thinking === undefined
          ? (() => {
              const model = launchModelRef(next);
              return model === undefined
                ? undefined
                : {
                    scope: { kind: next.kind, profileId: next.profile?.id ?? null },
                    ...(next.kind === "acp" && next.acpAgent
                      ? { acpAgentId: next.acpAgent.id }
                      : {}),
                    model,
                    choice: { level: null, variant: null },
                  };
            })()
          : undefined;
    if (target === undefined && thinking === undefined) return;
    void client.modelMemory
      ?.remember({
        ...(target === undefined ? {} : { target }),
        ...(thinking === undefined ? {} : { thinking }),
      })
      .catch(() => undefined);
  };
  const rememberLevel = (nextThinking: LaunchThinking) => {
    if (agent === undefined) return;
    const thinking = launchThinkingPreference(agent, nextThinking);
    if (thinking === undefined) return;
    void client.modelMemory?.remember({ thinking }).catch(() => undefined);
  };

  const promptText = draft.prompt.trim();
  const hasNonRetryableFailure = pendingAttachments.some(
    (entry) => entry.status === "failed" && (entry.error?.retryable === false || !entry.sourceFile),
  );
  // The parent's create owns the busy state once it starts; release the local submit guard so a
  // failed create can retry while its own `creating` prop keeps the control disabled.
  useEffect(() => {
    if (creating) submittingRef.current = false;
  }, [creating]);
  const busy = creating || waitingToCreate || submitting;
  const ready =
    !busy &&
    !projectMissing &&
    !hasNonRetryableFailure &&
    (promptText !== "" || pendingAttachments.length > 0) &&
    (pendingAttachments.length === 0 || (attachmentsSupported && agent !== undefined)) &&
    (agent === undefined || (agentProblem === undefined && !chatUnknown && !chatUnsupported));

  const submit = async () => {
    if (submittingRef.current || !ready || projectMissing) return;
    submittingRef.current = true;
    setSubmitting(true);
    let handedOff = false;
    try {
      const current = pendingRef.current;
      const needsUpload = current.filter(
        (entry) =>
          entry.status === "pending" ||
          (entry.status === "failed" && entry.error?.retryable !== false && entry.sourceFile),
      );
      if (needsUpload.length > 0) {
        setWaitingToCreate(true);
        try {
          await Promise.all(
            needsUpload.map((entry) =>
              entry.status === "failed"
                ? uploadEntry(entry)
                : (activeUploadsRef.current.get(entry.localId) ?? uploadEntry(entry)),
            ),
          );
        } finally {
          setWaitingToCreate(false);
        }
      }
      const settled = pendingRef.current;
      if (settled.some((entry) => entry.status !== "ready" || entry.attachment === undefined)) {
        return;
      }
      const finalPrompt = inlineAttachmentsEnabled
        ? rewriteAttachmentContextIdsForSend(promptText, settled)
        : promptText;
      const attachmentIds = settled.flatMap((entry) =>
        entry.attachment !== undefined ? [entry.attachment.id] : [],
      );
      onCreate({
        projectId: draft.projectId,
        ...(finalPrompt === "" ? {} : { prompt: finalPrompt }),
        ...(attachmentIds.length === 0 ? {} : { attachmentIds }),
        ...(agent === undefined
          ? {}
          : {
              agent: launchChoice(agent),
            }),
        workspace:
          draft.projectId === null
            ? { type: "scratch" }
            : workspace.key !== NEW_WORKTREE
              ? { type: "main-worktree" }
              : worktreeBase === ""
                ? { type: "new-branch" }
                : { type: "new-branch", baseBranch: worktreeBase },
      });
      handedOff = true;
    } finally {
      setSubmitting(false);
      if (!handedOff) submittingRef.current = false;
    }
  };

  return (
    <div className="task-composer-shell flex flex-auto flex-col justify-center min-h-0 my-0 mx-auto">
      <form
        aria-label="New task"
        aria-busy={busy || undefined}
        className="flex flex-col gap-chrome-control min-w-0"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        onDragOver={(event) => {
          if (canAttach && event.dataTransfer.types.includes("Files")) {
            event.preventDefault();
          }
        }}
        onDrop={(event) => {
          if (!canAttach || event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          addFiles(event.dataTransfer.files);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          // An open context popup owns Escape; the draft behind it must survive.
          if (picker !== null || event.defaultPrevented) return;
          event.preventDefault();
          event.stopPropagation();
          // A failed create is no reason to trap the keyboard: closing keeps the draft and its
          // error, so the shell must let the user leave.
          onCancel();
        }}
      >
        <ComposerSurface>
          <ComposerAttachments
            entries={inlineAttachments.visibleStripAttachments}
            onRetry={(entry) => {
              if (entry.sourceFile !== undefined) void uploadEntry(entry);
              else fileInput.current?.click();
            }}
            onRemove={inlineAttachments.requestRemove}
          />
          <PromptEditor
            ref={prompt}
            layout="prompt"
            aria-label="Prompt"
            placeholder="What should the agent do?"
            autoFocus
            spellCheck={false}
            value={draft.prompt}
            skills={activeSkillNames}
            includeContextReferences={inlineAttachmentsEnabled}
            renderContextChip={inlineAttachments.renderContextChip}
            onChange={(text) => {
              inlineAttachments.reconcileDraftChange(text);
              onDraftChange({ ...draft, prompt: text });
            }}
            onSelectionChange={autocomplete.onSelectionChange}
            onComposing={autocomplete.onComposing}
            onKeyDown={autocomplete.onKeyDown}
            aria-controls={autocomplete.open ? autocomplete.listId : undefined}
            aria-activedescendant={autocomplete.activeDescendantId}
            aria-expanded={autocomplete.open}
            onFiles={canAttach ? (files) => addFiles(files) : undefined}
            onEnter={() => void submit()}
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
                      if (files !== null && files.length > 0) addFiles(files);
                      event.target.value = "";
                    }}
                  />
                  <IconButton
                    label="Attach files"
                    icon="attach"
                    size="icon-sm"
                    disabled={creating}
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
                <TaskAgentButton
                  agent={agent}
                  context={draft.projectId === null ? {} : { projectId: draft.projectId }}
                  anchorRef={agentAnchor}
                  onOpen={() => onPickerChange("agent")(true)}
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
              {agent !== undefined && thinkingControlFor(agent.kind) !== null && (
                <TaskLevelMenu
                  agent={agent}
                  context={draft.projectId === null ? {} : { projectId: draft.projectId }}
                  onChoose={(thinking) => {
                    if (thinking === undefined) {
                      if (agent === undefined) return;
                      const model = launchModelRef(agent);
                      if (model !== undefined) {
                        void client.modelMemory
                          ?.remember({
                            thinking: {
                              scope: {
                                kind: agent.kind,
                                profileId: agent.profile?.id ?? null,
                              },
                              ...(agent.kind === "acp" && agent.acpAgent
                                ? { acpAgentId: agent.acpAgent.id }
                                : {}),
                              model,
                              choice: { level: null, variant: null },
                            },
                          })
                          .catch(() => undefined);
                      }
                      onDraftChange({ ...draft, agent: { ...agent, thinking: undefined } });
                      return;
                    }
                    rememberLevel(thinking);
                    onDraftChange({ ...draft, agent: { ...agent, thinking } });
                  }}
                />
              )}
            </div>
            <div className="flex flex-none items-center ml-auto">
              <Button
                type="submit"
                size="icon-sm"
                aria-label={busy ? "Creating task" : "Create task"}
                aria-busy={busy || undefined}
                disabled={!ready}
              >
                {busy ? <Spinner /> : <Icon name="up" />}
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
            onClick={() => onPickerChange("project")(true)}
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
                onOpenChange={onPickerChange("workspace")}
                onValueChange={(next) => {
                  if (next === null || !choices.some((choice) => choice.key === next)) return;
                  onDraftChange({
                    ...draft,
                    workspaceKey: next,
                    baseBranch:
                      next === NEW_WORKTREE
                        ? (draft.baseBranch ?? project.defaultBaseBranch)
                        : draft.baseBranch,
                  });

                  focusSoon();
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
              {(workspace.key === NEW_WORKTREE || checkoutBranch !== undefined) && (
                <span className="flex-none text-faint" aria-hidden="true">
                  /
                </span>
              )}
              {workspace.key === NEW_WORKTREE ? (
                <BranchControl
                  names={baseRefChoices}
                  remote={remoteBaseRefs}
                  status={baseRefStatus}
                  error={baseRefError}
                  value={worktreeBase}
                  onChange={(branch) => {
                    onDraftChange({ ...draft, baseBranch: branch });
                    focusSoon();
                  }}
                  onOpenChange={onPickerChange("branch")}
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

        {baseRefStatus === "error" && baseRefError !== undefined && failure === undefined && (
          <p className="m-0 text-status-error text-chrome leading-chrome-line" role="alert">
            {baseRefError}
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
            });
            onPickerChange("project")(false);
          }}
          onSetPinned={onSetPinned}
          onClose={() => onPickerChange("project")(false)}
          finalFocus={() => prompt.current?.getElement() ?? null}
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
          thinkingEnabled
          excludedKinds={agentAvailability
            .filter((availability) => !availability.chatDriver)
            .map((availability) => availability.kind)}
          defaultSelection={defaultLaunch(settings, profiles, config.agents)}
          onChange={(next, reason) => {
            rememberLaunchSelection(next, reason);
            onDraftChange({ ...draft, agent: next });
          }}
          onRememberedThinkingUnavailable={({ name }) => {
            toast.add({
              title: `The saved thinking choice for ${name} is unavailable. Using Default.`,
            });
          }}
          ref={agentPicker}
          onCommit={(target) => {
            // The picker owns its exit animation; it calls onClose once the card is gone.
            if (launchProblem(target, profiles, config.agents, config.acpAgents) === undefined)
              agentPicker.current?.close();
          }}
          onClose={() => onPickerChange("agent")(false)}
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
      {usingRememberedDefault && (
        <RememberedDefaultReconciler
          selection={resolvedDefaultAgent}
          context={draft.projectId === null ? {} : { projectId: draft.projectId }}
          onReconcile={(next) => onDraftChange({ ...draft, agent: next })}
        />
      )}
      {autocomplete.menu}
      {inlineAttachments.overlays}
    </div>
  );
}

/**
 * Only mounted when a new task is using an automatic remembered model from `modelMemory`.
 * If that model is absent from the ready catalog or disabled in Settings, reconciles the draft
 * onto the first visible favorite/model without adding extra catalog subscriptions otherwise.
 */
function RememberedDefaultReconciler({
  selection,
  context,
  onReconcile,
}: {
  selection: LaunchSelection;
  context: ModelContext;
  onReconcile: (next: LaunchSelection) => void;
}) {
  const scope = launchScope(selection);
  const catalog = useModelCatalog(
    {
      scope,
      context,
      ...(selection.profile?.revision === undefined
        ? {}
        : { expectedProfileRevision: selection.profile.revision }),
      ...(selection.acpAgent?.id === undefined ? {} : { acpAgentId: selection.acpAgent.id }),
    },
    true,
  );
  const prefs = useModelPreferences(scope);
  useEffect(() => {
    const next = reconcileRememberedLaunch(selection, catalog.catalog, prefs.policy, prefs.loaded);
    if (next !== selection) onReconcile(next);
  }, [selection, catalog.catalog, prefs.policy, prefs.loaded, onReconcile]);
  return null;
}

function TaskAgentButton({
  agent,
  context,
  anchorRef,
  onOpen,
}: {
  agent: LaunchSelection;
  context: ModelContext;
  anchorRef: RefObject<HTMLButtonElement | null>;
  onOpen: () => void;
}) {
  const active = launchModel(agent) !== undefined || agent.expectedModel !== undefined;
  const catalog = useModelCatalog(
    {
      scope: launchScope(agent),
      context,
      ...(agent.acpAgent ? { acpAgentId: agent.acpAgent.id } : {}),
      ...(agent.profile?.revision === undefined
        ? {}
        : { expectedProfileRevision: agent.profile.revision }),
    },
    active,
  );
  const label = launchModelLabel(agent, catalog.catalog?.models);
  return (
    <ModelPickerButton
      ref={anchorRef}
      kind={agent.kind}
      label={label ?? launchName(agent)}
      aria-label={`Agent ${[launchName(agent), label].filter(Boolean).join(" · ")}`}
      onClick={onOpen}
    />
  );
}

/**
 * The draft's level menu: the chosen model's own variants or reasoning levels, applied to the
 * draft. It shares the composer's dropdown shape with a running chat, but reads the launch
 * catalog, which is the only place those levels exist before a session starts.
 */
function TaskLevelMenu({
  agent,
  context,
  onChoose,
}: {
  agent: LaunchSelection;
  context: ModelContext;
  onChoose: (thinking: LaunchThinking | undefined) => void;
}) {
  const menu = useModelMenu({
    scope: launchScope(agent),
    context,
    ...(agent.profile?.revision === undefined
      ? {}
      : { expectedProfileRevision: agent.profile.revision }),
    ...(agent.acpAgent ? { acpAgentId: agent.acpAgent.id } : {}),
  });
  // OpenCode keeps the model in `expectedModel` rather than the launch flag, so the catalog row
  // is found by that ref; `launchCatalogRow` only matches the flag string.
  const expected = agent.expectedModel;
  const row =
    expected === undefined
      ? launchCatalogRow(agent, menu.all)
      : menu.all.find((model) => model.provider === expected.provider && model.id === expected.id);
  const variants = agent.kind === "opencode";
  const model = row === undefined ? agent.expectedModel : { provider: row.provider, id: row.id };
  const options = variants
    ? variantPickerKeys(row?.variants)
    : model === undefined
      ? []
      : [DEFAULT_LEVEL_KEY, ...(row?.reasoningLevels ?? [])];
  const modelKnown =
    model !== undefined || launchModelLabel(agent) !== undefined || agent.profile?.model != null;
  const catalogUsable = menu.catalog?.status === "ready" || menu.catalog?.status === "partial";
  if (
    !variants &&
    catalogUsable &&
    row?.reasoningLevels !== undefined &&
    row.reasoningLevels.length === 0 &&
    agent.thinking?.level === undefined
  )
    return null;
  const value = variants
    ? agent.thinking?.variant === undefined
      ? undefined
      : variantChoiceKey(agent.thinking.variant)
    : (agent.thinking?.level ?? (model === undefined ? undefined : DEFAULT_LEVEL_KEY));
  const label = variants
    ? agent.thinking?.variant !== undefined
      ? variantChoiceLabel(variantChoiceKey(agent.thinking.variant) ?? "")
      : modelKnown
        ? "Default"
        : "Unknown"
    : thinkingLabel({ explicitLevel: agent.thinking?.level, modelKnown });
  return (
    <DropdownMenu>
      <DropdownMenuButton
        aria-label={`${variants ? "Variant" : "Reasoning"} ${label}`}
        disabled={options.length === 0 || model === undefined}
      >
        <span className="min-w-0 truncate">{label}</span>
      </DropdownMenuButton>
      <DropdownMenuContent side="top" align="start" sideOffset={6}>
        <DropdownMenuRadioGroup
          value={value ?? ""}
          onValueChange={(next) => {
            if (model === undefined) return;
            if (!variants && next === DEFAULT_LEVEL_KEY) {
              onChoose(undefined);
              return;
            }
            onChoose(variants ? { model, variant: variantChoiceOf(next) } : { model, level: next });
          }}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem key={option} value={option} closeOnClick>
              {variants
                ? variantChoiceLabel(option)
                : option === DEFAULT_LEVEL_KEY
                  ? "Default"
                  : thinkingLevelLabel(option)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
