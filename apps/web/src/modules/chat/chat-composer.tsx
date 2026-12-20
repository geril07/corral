import {
  COMPOSER_INLINE_ATTACHMENTS,
  COMPOSER_REVIEW_COMMENTS,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { pendingFiles, type PendingUpload } from "./pending-attachments.ts";
import { ChatSendInput, type ChatDeclinePermissionsOutput } from "@corral/protocol/rpc";
import { useRequestDock, type Respond } from "./chat-request.tsx";
import { ConfirmedModel } from "./confirmed-model.tsx";
import {
  knownModelDisplayName,
  launchModelRef,
  ResolvedModelName,
  sameModelRef,
} from "./model-name.tsx";
import { recoveryQueueEntries, type ChatStoreSnapshot } from "@corral/client/chat-state";
import { useAttempt } from "../../common/hooks/use-attempt.ts";
import { useChatFeedback } from "./chat-feedback.tsx";
import type { ChatModelRef, ChatSwitchTarget } from "@corral/protocol/chat";
import type { AcpAgentDefinition, LaunchProfile } from "@corral/protocol/config";
import type { ModelContext } from "@corral/protocol/models";
import type {
  AgentKind,
  ChatCancelQueuedOutput,
  ChatSendMode,
  ChatSendQueuedNowOutput,
  FileSearchScope,
  LaunchSnapshot,
} from "@corral/protocol/rpc";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MouseEvent,
  type RefObject,
  type SetStateAction,
  type ReactNode,
  type Ref,
} from "react";
import {
  Button,
  ComposerSurface,
  ComposerToolbar,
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
  Spinner,
  toast,
  useTruncatedText,
  type ContextChipInfo,
  type PromptEditorHandle,
} from "../../common/ui/index.ts";
import { draftLeftAfterSend } from "./chat-draft.ts";
import {
  type PendingAttachment,
  ComposerAttachments,
  type ChatAttachmentApi,
} from "./chat-attachments.tsx";
import {
  DEFAULT_LEVEL_KEY,
  DEFAULT_VARIANT_KEY,
  levelPickerKeys,
  thinkingLevelLabel,
  variantChoiceKey,
  variantChoiceLabel,
  variantChoiceOf,
  variantPickerKeys,
} from "../../common/chat-variants.ts";
import { thinkingLabel } from "../../common/thinking-label.ts";
import { useOptionalCorralClient } from "../connection/index.ts";
import { modelDisplayName } from "../sessions/index.ts";
import { useModelCatalog } from "../settings/index.ts";
import type { StagedProviderSwitch } from "./chat-choice-dialog.tsx";
import { stagedSwitchLabel, stagedSwitchOf } from "./chat-choice-dialog.tsx";
import { ChatContextMeter } from "./chat-context.tsx";
import { LocalLinksUnavailable } from "./local-links.tsx";
import { ChatPrompt } from "./chat-prompt.tsx";
import { ChatQueueHints } from "./chat-queue-hints.tsx";
import type { QueuedEdit } from "./use-queued-edit.ts";
import { modifierPlatform } from "../keymap/index.ts";
import { useComposerCatalogAutocomplete } from "../../common/composer-autocomplete.tsx";
import { useServerFeatures } from "../../common/hooks/use-server-features.ts";
import type { ChatComposerCatalog } from "./use-chat-composer-catalog.ts";
import {
  rewriteAttachmentContextIdsForSend,
  useInlineAttachments,
} from "./use-inline-attachments.tsx";
import { reviewCommentsStore } from "./review-comments-store.ts";
import { useComposerReviewComments } from "./use-composer-review-comments.tsx";
/** How the composer turns its text into a `chat.send` while a turn runs. */
export type ChatSend = (
  text: string,
  mode: ChatSendMode,
  submitted: string,
  attachmentIds?: string[],
  reviewComments?: ReviewCommentRecord[],
) => Promise<void>;

function describeTurn(...parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => part !== undefined && part !== "").join(" · ");
}

/**
 * T3's `useShortcutModifierState`: the primary action follows the modifier that is held right now,
 * so Ctrl/Cmd-Enter and a modifier-click both queue without a setting. Losing the window or hiding
 * the page clears it, because a keyup that never arrives would leave the button stuck on Queue.
 */
function useComposerModifierHeld(enabled: boolean): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!enabled) return undefined;
    const update = (event: KeyboardEvent) => {
      setHeld(/mac|iphone|ipad|ipod/i.test(navigator.platform) ? event.metaKey : event.ctrlKey);
    };
    const clear = () => setHeld(false);
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clear);
    };
  }, [enabled]);
  return held;
}

export interface ChatComposerProps {
  stopped?: { notice?: ReactNode } | undefined;
  /** Workspace-owned per-session text survives replacing the chat with another view. */
  draft: string;
  onDraftChange: Dispatch<SetStateAction<string>>;
  /** The session's kind; the model picker and transcript rows use it. */
  agent: AgentKind;
  /**
   * The matched driver's `followUp` declaration. `undefined` until the capabilities answer, or
   * when this build has no record for the agent, keeps today's offer instead of stripping it.
   */
  followUp: boolean | undefined;
  /**
   * The matched driver's `steer` declaration. `undefined` keeps the offer; `false` makes a running
   * turn's Enter queue instead.
   */
  steer?: boolean | undefined;
  /** This agent's model control is a named variant instead of a thinking level. */
  variants?: boolean | undefined;
  /** Whether the driver declared thinking-level support; false hides the control. */
  reasoningSupported?: boolean | undefined;
  canChooseAgent: boolean;
  modelPickerAnchor?: Ref<HTMLButtonElement> | undefined;
  reasoningPickerAnchor?: Ref<HTMLButtonElement> | undefined;
  onRespond: Respond;
  onDeclinePermissions?: ((ids: string[]) => Promise<ChatDeclinePermissionsOutput>) | undefined;
  onSend: ChatSend;
  /** Removes one queue row; the answer says whether it was still there. */
  onCancelQueued?: ((id: string) => Promise<ChatCancelQueuedOutput>) | undefined;
  /** Replaces one queued row in place, keeping its order, target and accepted time. */
  onEditQueued?: QueuedEdit | undefined;
  /** Dispatches one queued row now, steering or starting its own turn. */
  onSendQueuedNow?: ((id: string) => Promise<ChatSendQueuedNowOutput>) | undefined;
  /** Whether the composer currently holds a queued row's text and files rather than the draft. */
  editingQueued?: boolean | undefined;
  /** Saves the open queued edit; the composer's primary action and Enter call it. */
  onSaveQueuedEdit?: (() => void) | undefined;
  /** Shared by the button, prefix and palette; true while the abort RPC is pending. */
  aborting: boolean;
  onAbort: () => Promise<void>;
  onStopSession?: () => Promise<void>;
  /** Opens the model chooser; the workspace owns the dialog so the palette can open it too. */
  onChangeModel: () => void;
  /** Opens the reasoning-level chooser; the fallback when the host cannot apply a level directly. */
  onChangeReasoning: () => void;
  /** Applies one level or variant from the composer's own dropdown. */
  onChooseLevel?: ((level: string) => Promise<void> | void) | undefined;
  /** Provider switch staged for the next message in this composer, if any. */
  stagedSwitch?: StagedProviderSwitch | null | undefined;
  /** Configured names for a server-restored staged target. */
  stagedProfiles?: readonly LaunchProfile[] | undefined;
  stagedAcpAgents?: Readonly<Record<string, AcpAgentDefinition>> | undefined;
  /** Stages (or clears, with `null`) a provider switch for the next message. */
  onStageSwitch?: ((staged: StagedProviderSwitch | null) => Promise<void> | void) | undefined;
  /** Cancels the staged provider switch and reverts to the current provider. */
  onCancelStagedSwitch?: (() => void) | undefined;
  /** The task or project whose workspace resolves a staged target's model catalog. */
  modelContext?: ModelContext | undefined;
  /** Explicitly retries an undelivered provider-switch row with its captured payload. */
  onRetryQueuedSwitch?: ((id: string) => Promise<void>) | undefined;
  /** Executes a staged provider switch when the user submits their next message. */
  onSwitchProvider?:
    | ((
        target: ChatSwitchTarget,
        text: string,
        mode?: ChatSendMode,
        attachmentIds?: string[],
        reviewComments?: ReviewCommentRecord[],
      ) => Promise<void>)
    | undefined;
  /** Opens a workspace file tab (e.g. from a review-comment chip details popover). */
  onOpenFile?:
    | ((
        path: string,
        options?: { line?: number | undefined; endLine?: number | undefined },
      ) => void)
    | undefined;
  attachments?: ChatAttachmentApi | undefined;
  /** Active enabled user-invocable skill names recognized as `$skill` chips. */
  skills?: ReadonlySet<string> | undefined;
  /** Whether the active driver advertises `/` slash commands (`undefined` allows them). */
  slashCommandsSupported?: boolean | undefined;
  /** Whether the active driver advertises `$` skills (strictly requires `true`). */
  skillsSupported?: boolean | undefined;
  /** The session's launch snapshot; stopped chats use its model until history supplies a choice. */
  launch?: LaunchSnapshot | null | undefined;
  /** Session launch profile id/revision and ACP id used for cold `chat.commandsCatalog` reads. */
  catalogProfileId?: string | null | undefined;
  catalogProfileRevision?: string | null | undefined;
  catalogAcpAgentId?: string | null | undefined;
  /** Incremented on `chat.reload` so cold command/skill catalogs refresh past the server TTL. */
  catalogReloadKey?: number | undefined;
}

export function useComposerState(
  attachmentApi: ChatAttachmentApi | undefined,
  connected: boolean,
  sessionId: string | undefined,
) {
  const submission = useAttempt();
  const report = useChatFeedback();
  const attachmentBlock = !connected
    ? "Not connected to the server."
    : submission.pending
      ? "Wait for the message to send."
      : undefined;
  // The bar's labels come from the live state, so a selection change cannot leave a stale promise.
  // It records the selection it was opened for; a different one hides it during render rather than
  // synchronising state from an effect.
  const [steerChoice, setSteerChoice] = useState<string | null>(null);
  const files = useMemo(() => pendingFiles(sessionId), [sessionId]);
  useEffect(() => {
    if (sessionId !== undefined) return undefined;
    return () => {
      for (const entry of files.getSnapshot()) {
        if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
      }
    };
  }, [files, sessionId]);
  const pendingAttachments = useSyncExternalStore(files.subscribe, files.getSnapshot);
  const setPendingAttachments = files.change;
  const uploading = pendingAttachments.some((entry) => entry.status === "pending");
  const attachmentIssue =
    pendingAttachments.length > 0 && !attachmentApi ? "Attachments are not supported." : undefined;
  const upload = (entry: PendingAttachment): Promise<void> => {
    const { sourceFile, localId, fileName } = entry;
    if (!sourceFile || !attachmentApi || attachmentBlock || files.uploads.has(localId)) {
      return Promise.resolve();
    }
    const controller = new AbortController();
    const pending: PendingAttachment = {
      ...entry,
      status: "pending",
      error: undefined,
      progress: undefined,
    };
    setPendingAttachments((current) =>
      current.map((item) => (item.localId === localId ? pending : item)),
    );
    const setProgress = (progress: number) => {
      if (files.uploads.get(localId)?.controller !== controller) return;
      setPendingAttachments((current) =>
        current.map((item) =>
          item.localId === localId && item.status === "pending" ? { ...item, progress } : item,
        ),
      );
    };
    let settle!: () => void;
    const task: PendingUpload = {
      controller,
      promise: new Promise<void>((resolve) => {
        settle = resolve;
      }),
    };
    files.uploads.set(localId, task);
    void attachmentApi
      .upload(sourceFile, { signal: controller.signal, onProgress: setProgress })
      .then(
        (attachment) => {
          if (files.uploads.get(localId) !== task) return;
          toast.close(`attachment-upload:${localId}`);
          setPendingAttachments((current) =>
            current.map((item) =>
              item.localId === localId
                ? { ...pending, status: "ready", attachment, progress: undefined }
                : item,
            ),
          );
        },
        (error: unknown) => {
          if (files.uploads.get(localId) !== task || controller.signal.aborted) return;
          const problem = report("upload file", error, `attachment-upload:${localId}`, fileName);
          setPendingAttachments((current) =>
            current.map((item) =>
              item.localId === localId
                ? { ...pending, status: "failed", error: problem, progress: undefined }
                : item,
            ),
          );
        },
      )
      .finally(() => {
        if (files.uploads.get(localId) === task) files.uploads.delete(localId);
        settle();
      });
    return task.promise;
  };
  const addFiles = (incoming: Iterable<File>): PendingAttachment[] => {
    const added: PendingAttachment[] = [];
    for (const file of incoming) {
      const reason = !attachmentApi
        ? "This agent does not support attachments."
        : (attachmentBlock ?? (file.size === 0 ? "The file is empty." : undefined));
      if (reason) {
        report("attach file", reason, `attach:${file.name}`, file.name);
        continue;
      }
      const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;

      const entry: PendingAttachment = {
        localId: crypto.randomUUID(),
        status: "pending",
        fileName: file.name,
        mimeType: file.type,
        byteSize: file.size,
        progress: undefined,
        sourceFile: file,
        previewUrl,
      };
      added.push(entry);
      setPendingAttachments((current) => [...current, entry]);
      void upload(entry);
    }
    return added;
  };
  /**
   * The composer's attachments move as one set when a queued edit opens: the ordinary draft's own
   * files wait with that draft, and the returned live set belongs to the edit.
   */
  const takePendingAttachments = useCallback(() => {
    const taken = files.getSnapshot();
    files.set([]);
    return taken;
  }, [files]);
  const replacePendingAttachments = files.change;
  const appendPendingAttachments = files.append;
  /** Drops a set the user will not send: its previews are the only owner of those object URLs. */
  const releasePendingAttachments = useCallback(
    (attachments: readonly PendingAttachment[]) => {
      for (const entry of attachments) {
        const task = files.uploads.get(entry.localId);
        if (task !== undefined) {
          files.uploads.delete(entry.localId);
          task.controller.abort();
        }
        toast.close(`attachment-upload:${entry.localId}`);
        if (entry.previewUrl === undefined) continue;
        URL.revokeObjectURL(entry.previewUrl);
      }
    },
    [files],
  );
  const removePendingAttachment = (entry: PendingAttachment) => {
    releasePendingAttachments([entry]);
    setPendingAttachments((current) => current.filter((item) => item.localId !== entry.localId));
  };
  const clearPendingAttachments = () => {
    const current = files.getSnapshot();
    releasePendingAttachments(current);
    setPendingAttachments((entries) => entries.filter((entry) => !current.includes(entry)));
  };
  /**
   * T3's send-time preparation: failed files that still have their bytes are retried once, then
   * the send waits for every in-flight upload before deciding whether the message can go out.
   */
  const waitForAttachments = async (): Promise<PendingAttachment[]> => {
    for (const entry of files.getSnapshot()) {
      if (
        entry.status === "failed" &&
        entry.sourceFile !== undefined &&
        entry.error?.retryable !== false
      ) {
        void upload(entry);
      }
    }
    while (files.uploads.size > 0) {
      await Promise.allSettled([...files.uploads.values()].map((task) => task.promise));
    }
    return files.getSnapshot();
  };
  return {
    connected,
    submission,
    report,
    attachmentBlock,
    attachmentIssue,
    upload,
    steerChoice,
    setSteerChoice,
    pendingAttachments,
    getPendingAttachments: () => files.getSnapshot(),
    setPendingAttachments,
    uploading,
    waitForAttachments,
    addFiles,
    removePendingAttachment,
    clearPendingAttachments,
    takePendingAttachments,
    replacePendingAttachments,
    appendPendingAttachments,
    releasePendingAttachments,
  };
}

interface LevelOption {
  value: string;
  label: string;
}

const EMPTY_MODEL_CONTEXT: ModelContext = {};

function levelLabel(variants: boolean, value: string | null | undefined): string {
  return (
    (variants
      ? value == null
        ? undefined
        : variantChoiceLabel(value)
      : value == null
        ? undefined
        : thinkingLevelLabel(value)) ?? (variants ? "Variant" : "Thinking")
  );
}

function ReasoningDropdown({
  variants,
  levelValue,
  options,
  loading = false,
  busy = false,
  anchor,
  onChangeReasoning,
  onChoose,
  focusComposer,
  label,
}: {
  variants: boolean;
  levelValue: string | null | undefined;
  options: readonly LevelOption[];
  loading?: boolean | undefined;
  busy?: boolean | undefined;
  anchor?: Ref<HTMLButtonElement> | undefined;
  onChangeReasoning: () => void;
  onChoose?: ((value: string) => void) | undefined;
  focusComposer: () => void;
  label?: string | undefined;
}) {
  const reasoning = label ?? levelLabel(variants, levelValue);
  const { observe, clipped } = useTruncatedText(reasoning);
  return (
    <DropdownMenu>
      <DropdownMenuButton
        buttonRef={anchor}
        aria-label={
          variants
            ? `Variant ${reasoning}`
            : reasoning === "Thinking"
              ? reasoning
              : `Reasoning ${reasoning}`
        }
        aria-busy={loading || busy || undefined}
        disabled={options.length === 0 || busy}
      >
        <span ref={observe} className="min-w-0 truncate" title={clipped ? reasoning : undefined}>
          {reasoning}
        </span>
      </DropdownMenuButton>
      <DropdownMenuContent side="top" align="start" sideOffset={6}>
        <DropdownMenuRadioGroup
          value={levelValue ?? ""}
          onValueChange={(value) => {
            if (onChoose === undefined) {
              onChangeReasoning();
              return;
            }
            onChoose(value);
            // The menu hands focus back to its trigger; the user was typing.
            window.setTimeout(focusComposer, 0);
          }}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value} closeOnClick>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function stagedLevelValue(staged: StagedProviderSwitch, variants: boolean): string | undefined {
  if (variants) {
    const variant = staged.target.variant;
    return variant === undefined ? undefined : variantChoiceKey(variant);
  }
  return staged.target.level ?? undefined;
}

function StagedLevelMenu(props: {
  staged: StagedProviderSwitch;
  variants: boolean;
  context: ModelContext;
  pendingValue?: string | undefined;
  busy?: boolean | undefined;
  anchor?: Ref<HTMLButtonElement> | undefined;
  onChangeReasoning: () => void;
  onChoose?: ((value: string) => void) | undefined;
  focusComposer: () => void;
}) {
  const levelValue = props.pendingValue ?? stagedLevelValue(props.staged, props.variants);
  const client = useOptionalCorralClient();
  if (client === undefined) {
    return (
      <ReasoningDropdown
        variants={props.variants}
        levelValue={levelValue}
        options={[]}
        busy={props.busy}
        anchor={props.anchor}
        onChangeReasoning={props.onChangeReasoning}
        onChoose={props.onChoose}
        focusComposer={props.focusComposer}
      />
    );
  }
  return <StagedCatalogLevelMenu {...props} levelValue={levelValue} />;
}

function StagedCatalogLevelMenu({
  staged,
  variants,
  context,
  levelValue,
  busy,
  anchor,
  onChangeReasoning,
  onChoose,
  focusComposer,
}: {
  staged: StagedProviderSwitch;
  variants: boolean;
  context: ModelContext;
  levelValue: string | undefined;
  busy?: boolean | undefined;
  anchor?: Ref<HTMLButtonElement> | undefined;
  onChangeReasoning: () => void;
  onChoose?: ((value: string) => void) | undefined;
  focusComposer: () => void;
}) {
  const target = staged.target;
  const model = target.model;
  const catalog = useModelCatalog(
    {
      scope: { kind: target.kind, profileId: target.profileId },
      context,
      ...(target.profileRevision === null
        ? {}
        : { expectedProfileRevision: target.profileRevision }),
    },
    model !== null,
  );
  const row =
    model === null || catalog.catalog === undefined
      ? undefined
      : catalog.catalog.models.find(
          (candidate) => candidate.provider === model.provider && candidate.id === model.id,
        );
  const ready =
    catalog.catalog !== undefined &&
    (catalog.catalog.status === "ready" || catalog.catalog.status === "partial");
  const options: LevelOption[] =
    !ready || row === undefined
      ? []
      : variants
        ? variantPickerKeys(row.variants).map((key) => ({
            value: key,
            label: variantChoiceLabel(key),
          }))
        : levelPickerKeys(row.reasoningLevels).map((level) => ({
            value: level,
            label: thinkingLevelLabel(level),
          }));
  return (
    <ReasoningDropdown
      variants={variants}
      levelValue={levelValue ?? (!variants && options.length > 0 ? DEFAULT_LEVEL_KEY : undefined)}
      options={options}
      loading={model !== null && catalog.loading && !catalog.disconnected}
      busy={busy}
      anchor={anchor}
      onChangeReasoning={onChangeReasoning}
      onChoose={onChoose}
      focusComposer={focusComposer}
    />
  );
}

/**
 * Resolves OpenCode variant options from the shared model catalog when live chat state does not
 * carry the active model's variants (for example, when the driver's single startup read raced
 * provider loading). Mirrors `ResolvedModelName` and `StagedCatalogLevelMenu`.
 */
function CatalogVariantMenu({
  agent,
  model,
  context,
  profileId,
  profileRevision,
  acpAgentId,
  levelValue,
  busy,
  anchor,
  onChangeReasoning,
  onChoose,
  focusComposer,
  label,
}: {
  agent: AgentKind;
  model: ChatModelRef;
  context: ModelContext;
  profileId?: string | null | undefined;
  profileRevision?: string | null | undefined;
  acpAgentId?: string | null | undefined;
  levelValue: string | null | undefined;
  busy?: boolean | undefined;
  anchor?: Ref<HTMLButtonElement> | undefined;
  onChangeReasoning: () => void;
  onChoose?: ((value: string) => void) | undefined;
  focusComposer: () => void;
  label?: string | undefined;
}) {
  const catalog = useModelCatalog(
    {
      scope: { kind: agent, profileId: profileId ?? null },
      context,
      ...(profileRevision == null ? {} : { expectedProfileRevision: profileRevision }),
      ...(acpAgentId == null ? {} : { acpAgentId }),
    },
    true,
  );
  const row =
    catalog.catalog === undefined
      ? undefined
      : catalog.catalog.models.find((candidate) => sameModelRef(candidate, model));
  const ready =
    catalog.catalog !== undefined &&
    (catalog.catalog.status === "ready" || catalog.catalog.status === "partial");
  const options: LevelOption[] =
    !ready || row === undefined
      ? []
      : variantPickerKeys(row.variants).map((key) => ({
          value: key,
          label: variantChoiceLabel(key),
        }));
  return (
    <ReasoningDropdown
      variants
      levelValue={levelValue}
      options={options}
      loading={catalog.loading && !catalog.disconnected}
      busy={busy}
      anchor={anchor}
      onChangeReasoning={onChangeReasoning}
      onChoose={onChoose}
      focusComposer={focusComposer}
      label={label}
    />
  );
}

export function ChatComposer({
  state,
  snapshot,
  composerRef,
  focusComposer,
  draft,
  onDraftChange: setDraft,
  agent,
  followUp,
  steer,
  stopped,
  variants = false,
  reasoningSupported,
  canChooseAgent,
  modelPickerAnchor,
  reasoningPickerAnchor,
  onSend,
  onRespond,
  onDeclinePermissions,
  refreshRequests,
  sessionId,
  onCancelQueued,
  editingQueued = false,
  onSaveQueuedEdit,
  aborting,
  onAbort,
  onStopSession,
  onChangeModel,
  onChangeReasoning,
  onChooseLevel,
  stagedSwitch = null,
  stagedProfiles = [],
  stagedAcpAgents = {},
  onStageSwitch,
  onCancelStagedSwitch,
  modelContext = EMPTY_MODEL_CONTEXT,
  onRetryQueuedSwitch,
  onSwitchProvider,
  onOpenFile,
  attachments: attachmentApi,
  skills,
  commandsCatalog,
  launch,
  catalogProfileId,
  catalogProfileRevision,
  catalogAcpAgentId,
}: ChatComposerProps & {
  refreshRequests: (() => void) | undefined;
  sessionId: string;
  state: ReturnType<typeof useComposerState>;
  snapshot: ChatStoreSnapshot;
  composerRef: RefObject<PromptEditorHandle | null>;
  focusComposer: () => void;
  commandsCatalog?: ChatComposerCatalog | undefined;
}) {
  const {
    submission,
    report,
    attachmentBlock,
    attachmentIssue,
    upload,
    steerChoice,
    setSteerChoice,
    pendingAttachments,
    getPendingAttachments,
    setPendingAttachments,
    uploading,
    waitForAttachments,
    addFiles,
    removePendingAttachment,
    clearPendingAttachments,
    appendPendingAttachments,
  } = state;
  const [dragging, setDragging] = useState(false);
  const [pendingLevelState, setPendingLevelState] = useState<{
    sessionId: string;
    value: string;
  } | null>(null);
  const levelRequestId = useRef(0);
  const [pendingStagedLevelState, setPendingStagedLevelState] = useState<{
    sessionId: string;
    value: string;
  } | null>(null);
  const stagedLevelRequestId = useRef(0);
  const pendingLevel =
    pendingLevelState !== null && pendingLevelState.sessionId === sessionId
      ? pendingLevelState.value
      : undefined;
  const pendingStagedLevel =
    pendingStagedLevelState !== null && pendingStagedLevelState.sessionId === sessionId
      ? pendingStagedLevelState.value
      : undefined;
  const modelSelectionPending = snapshot.state.modelSelectionPending === true;
  const levelApplying = pendingLevel !== undefined || modelSelectionPending;
  const client = useOptionalCorralClient();
  const serverFeatures = useServerFeatures(client);
  const inlineAttachmentsEnabled = serverFeatures?.includes(COMPOSER_INLINE_ATTACHMENTS) === true;
  const reviewCommentsEnabled = serverFeatures?.includes(COMPOSER_REVIEW_COMMENTS) === true;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inlineAttachments = useInlineAttachments({
    enabled: inlineAttachmentsEnabled,
    draft,
    editorRef: composerRef,
    pendingAttachments,
    setPendingAttachments,
    getLiveAttachments: getPendingAttachments,
    onDraftChange: setDraft,
    onRetry: (entry) => {
      if (entry.sourceFile) void upload(entry);
      else fileInputRef.current?.click();
    },
    onChooseFile: () => fileInputRef.current?.click(),
    onRemoveEntry: removePendingAttachment,
    onRestoreEntry: (entry) => {
      if (entry.status === "pending" && entry.sourceFile !== undefined) {
        void upload(entry);
      }
    },
  });
  const composerReviewComments = useComposerReviewComments({
    sessionId,
    draft,
    setDraft,
    onOpenFile,
  });
  const renderContextChip = useCallback(
    (info: ContextChipInfo) => {
      if (info.kind === "review-comment") return composerReviewComments.renderContextChip(info);
      return inlineAttachments.renderContextChip(info);
    },
    [composerReviewComments, inlineAttachments],
  );
  const attachFiles = (incoming: Iterable<File>) => {
    const added = addFiles(incoming);
    inlineAttachments.insertForNewEntries(added);
  };
  const searchScope = useMemo<FileSearchScope>(() => ({ sessionId }), [sessionId]);
  const autocomplete = useComposerCatalogAutocomplete({
    client,
    fileScope: searchScope,
    editorRef: composerRef,
    commands: commandsCatalog?.commands,
    skills: commandsCatalog?.skills,
    slashCommandsEnabled: commandsCatalog?.slashCommandsEnabled ?? false,
    skillsEnabled: commandsCatalog?.skillsEnabled ?? false,
    catalogResetKey: commandsCatalog?.resetKey ?? "",
  });
  const sending = submission.pending;
  const dock = useRequestDock(snapshot.items, onRespond, refreshRequests, sending, focusComposer);
  const permissionIds = dock.pending
    .filter(
      (item) =>
        item.category === "permission" && (item.request === "select" || item.request === "confirm"),
    )
    .map((item) => item.id);
  const redirect = permissionIds.includes(dock.current?.id ?? "");
  const latest = useRef<{
    sessionId: string;
    draft: string;
    pendingAttachments: PendingAttachment[];
    permissionIds: string[];
  } | null>(null);
  useLayoutEffect(() => {
    latest.current = { sessionId, draft, pendingAttachments, permissionIds };
    return () => {
      latest.current = null;
    };
  });
  // The prop is this client's optimistic copy and outranks a durable target that an earlier stage
  // call left behind. The workspace clears it when its own stage call settles, so the server value
  // becomes authoritative then; the per-session guard keeps an older response from clearing it.
  const serverStaged =
    snapshot.state.stagedSwitch == null
      ? null
      : stagedSwitchOf(snapshot.state.stagedSwitch, {
          profiles: stagedProfiles,
          acpAgents: stagedAcpAgents,
          models: snapshot.state.models,
        });
  const effectiveStaged = stagedSwitch ?? serverStaged;
  // The composer is the next turn's choice; an answer and the running turn keep the model they
  // actually ran on, so the two are never shown as one fact.
  const nextChoice = snapshot.state.selection ?? null;
  const chosen = nextChoice?.model ?? snapshot.state.model;
  const applied = snapshot.state.model;
  const sameModel = sameModelRef(chosen, applied);
  const chosenName =
    chosen === null
      ? undefined
      : modelDisplayName(
          sameModel && applied !== null
            ? applied
            : (snapshot.state.models.find(
                (model) => model.id === chosen.id && model.provider === chosen.provider,
              ) ?? chosen),
        );
  const variant = (() => {
    if (nextChoice?.variant !== undefined) return variantChoiceKey(nextChoice.variant);
    // An untouched selection leaves the native variant alone; the confirmed native value is what
    // the next turn still runs with. A model-only next choice starts at the native Default.
    if (nextChoice === null || sameModel)
      return snapshot.state.variant === undefined
        ? undefined
        : variantChoiceKey(snapshot.state.variant);
    return DEFAULT_VARIANT_KEY;
  })();
  // The menu's value is the key the picker uses, so OpenCode's native Default stays distinct from
  // a variant whose name is literally Default.
  const chosenModelEntry =
    chosen === null
      ? undefined
      : snapshot.state.models.find(
          (model) => model.id === chosen.id && model.provider === chosen.provider,
        );
  const levelValue = variants
    ? variant
    : nextChoice === null
      ? snapshot.state.reasoning
      : (nextChoice.level ?? (sameModel ? snapshot.state.reasoning : null));
  const variantText = variant === undefined ? "Unknown" : variantChoiceLabel(variant);
  const thinkingText = (() => {
    if (nextChoice?.level !== undefined && nextChoice.level !== null)
      return thinkingLabel({ explicitLevel: nextChoice.level, modelKnown: true });
    if (nextChoice === null || sameModel) {
      if (applied === null) return "Unknown";
      return thinkingLabel({
        effectiveLevel: snapshot.state.reasoning,
        modelKnown: true,
      });
    }
    const defaultInfo = snapshot.state.reasoningDefault;
    const matchesDefault =
      defaultInfo !== undefined &&
      defaultInfo.model.provider === nextChoice.model.provider &&
      defaultInfo.model.id === nextChoice.model.id;
    if (chosenModelEntry === undefined && !matchesDefault) return "Unknown";
    const knownDefault =
      matchesDefault && defaultInfo?.source !== "unknown" ? defaultInfo?.level : null;
    return thinkingLabel({ effectiveLevel: knownDefault, modelKnown: true });
  })();
  const reasoning = variants ? variantText : thinkingText;
  const levelOptions = variants
    ? variantPickerKeys(chosenModelEntry?.variants).map((key) => ({
        value: key,
        label: variantChoiceLabel(key),
      }))
    : snapshot.state.reasoningLevels.map((level) => ({
        value: level,
        label: thinkingLevelLabel(level),
      }));
  const levelsLoading = !variants && snapshot.state.reasoningStatus === "loading";
  const levelsKnownEmpty =
    !variants &&
    chosenModelEntry?.reasoningLevels !== undefined &&
    chosenModelEntry.reasoningLevels.length === 0 &&
    snapshot.state.reasoningLevels.length === 0 &&
    !levelsLoading &&
    (nextChoice?.level ?? null) === null;
  const showThinkingControl = variants || (reasoningSupported !== false && !levelsKnownEmpty);
  const runningModelRef = chosen ?? launchModelRef(launch);
  const runningKnownName = knownModelDisplayName(applied, chosenModelEntry, chosen);
  const runningFallbackName =
    chosen === null
      ? undefined
      : sameModel && applied !== null
        ? modelDisplayName(applied)
        : chosenModelEntry === undefined
          ? undefined
          : modelDisplayName(chosenModelEntry);
  const working = snapshot.state.turn === "working";
  // OpenCode's submit control: a running turn with nothing typed (and nothing attached) offers
  // Stop instead of Send. An open queued edit owns the action instead.
  const stopping =
    working &&
    !editingQueued &&
    draft.trim() === "" &&
    pendingAttachments.length === 0 &&
    composerReviewComments.comments.length === 0;
  // A driver that does not declare follow-ups gets steer from both Enter and the chord; the chord
  // reaches follow-up only for the drivers that do (`chat.capabilities`, protocol 10).
  const followUpOffered = followUp !== false;
  // Enter queues while a turn runs when the agent cannot steer; Ctrl/Cmd shows the same offer
  // without changing any setting, and releasing it returns Enter to steer.
  const alternateHeld = useComposerModifierHeld(working && followUpOffered);
  const isQueuing = working && followUpOffered && (steer === false || alternateHeld);
  // A keyboard activation has the button focused; move the keyboard back before the action
  // disables it, because Chromium drops a disabled button's focus to <body>. A pointer press
  // never focuses the button (`onMouseDown` below), so focus stays where the user left it.
  const keepKeyboardInComposer = (event: MouseEvent<HTMLButtonElement>) => {
    if (document.activeElement === event.currentTarget) focusComposer();
  };

  /**
   * A steer writes into the turn that is running, so a different pending model or level cannot be
   * applied by it. Offer the explicit safe actions instead of silently steering on the old choice.
   */
  const modelDiffers =
    working &&
    nextChoice !== null &&
    (nextChoice.model.id !== applied?.id || nextChoice.model.provider !== applied?.provider);
  const levelDiffers =
    working &&
    nextChoice !== null &&
    !variants &&
    nextChoice.level !== null &&
    nextChoice.level !== snapshot.state.reasoning;
  const variantDiffers =
    working &&
    nextChoice !== null &&
    variants &&
    nextChoice.variant !== undefined &&
    variantChoiceKey(nextChoice.variant) !== variantChoiceKey(snapshot.state.variant);
  const steerDiffers = modelDiffers || levelDiffers || variantDiffers;
  const nextLevelKey = variants ? variant : (nextChoice?.level ?? undefined);
  const runningLevelKey = variants
    ? variantChoiceKey(snapshot.state.variant)
    : (snapshot.state.reasoning ?? undefined);
  const levelText = (key: string | undefined) =>
    key === undefined ? undefined : variants ? variantChoiceLabel(key) : thinkingLevelLabel(key);
  const nextLevel = levelText(nextLevelKey);
  const runningLevel = levelText(runningLevelKey);
  const nextModel = chosenName ?? nextChoice?.model.id ?? "the selected model";
  const runningModel = applied?.name ?? applied?.id ?? "the running model";
  const nextTurnDescription = describeTurn(nextModel, nextLevel);
  const runningTurnDescription = describeTurn(runningModel, runningLevel);
  // A choice made through the picker replaces the action the bar promised; a bar that outlived the
  // running turn has nothing left to steer either. Typing and sending clear it above.
  const selectionSignature =
    nextChoice === null
      ? ""
      : `${nextChoice.model.provider ?? ""}/${nextChoice.model.id}/${nextChoice.level ?? ""}/${variantChoiceKey(nextChoice.variant) ?? ""}`;
  const steerChoiceOpen = working && steerChoice === selectionSignature;

  const sendBlocked = snapshot.state.sendBlocked ?? null;
  const sessionStop = useAttempt();
  const stopSession =
    !editingQueued &&
    (sendBlocked?.reason === "boundary-unknown" || sendBlocked?.reason === "delivery-uncertain")
      ? onStopSession
      : undefined;
  const stopLabel = stopSession ? "Stop session" : "Stop";

  /**
   * Restores an undelivered row's text and attachments into the composer, preserving any existing
   * draft first so newer words are never silently overwritten.
   */
  const restoreUndelivered = async (id: string) => {
    if (onCancelQueued === undefined) return;

    try {
      const result = await onCancelQueued(id);
      if (result.text !== null && result.text !== "") {
        const restoredText = result.text;
        setDraft((current) =>
          current.trim() === "" ? restoredText : `${current}\n\n${restoredText}`,
        );
      }
      if (result.attachments !== undefined && result.attachments.length > 0) {
        appendPendingAttachments(result.attachments);
      }
      if (result.reviewComments !== undefined && result.reviewComments.length > 0) {
        reviewCommentsStore.addMany(sessionId, result.reviewComments);
      }
      focusComposer();
    } catch (error) {
      report("restore message", error, `restore message:${id}`);
    }
  };

  /** Dismisses an undelivered row without touching the composer's current draft. */
  const dismissUndelivered = async (id: string) => {
    if (onCancelQueued === undefined) return;

    try {
      await onCancelQueued(id);
    } catch (error) {
      report("dismiss message", error, `dismiss message:${id}`);
    }
  };

  /** An undelivered switch is retried only by this explicit action, with its captured payload. */
  const retryQueuedSwitch = async (id: string) => {
    if (onRetryQueuedSwitch === undefined) return;

    try {
      await onRetryQueuedSwitch(id);
    } catch (error) {
      report("retry provider switch", error, `retry provider switch:${id}`);
    }
  };

  const chooseLevel =
    onChooseLevel === undefined
      ? undefined
      : (value: string) => {
          const requestId = ++levelRequestId.current;
          setPendingLevelState({ sessionId, value });
          void Promise.resolve(onChooseLevel(value)).finally(() => {
            if (levelRequestId.current === requestId) {
              setPendingLevelState((current) =>
                current?.sessionId === sessionId ? null : current,
              );
            }
          });
        };

  const chooseStagedLevel = (staged: StagedProviderSwitch, variantMode: boolean, value: string) => {
    if (onStageSwitch === undefined) return;
    const { variant: _previousVariant, ...base } = staged.target;
    const target: ChatSwitchTarget = variantMode
      ? { ...base, level: null, variant: variantChoiceOf(value) }
      : { ...base, level: value === DEFAULT_LEVEL_KEY ? null : value };
    const requestId = ++stagedLevelRequestId.current;
    setPendingStagedLevelState({ sessionId, value });
    void Promise.resolve(onStageSwitch({ ...staged, target }))
      .catch((error) => {
        report("change staged reasoning", error);
      })
      .finally(() => {
        if (stagedLevelRequestId.current === requestId) {
          setPendingStagedLevelState((current) =>
            current?.sessionId === sessionId ? null : current,
          );
        }
      });
  };

  const send = async (mode: ChatSendMode, options: { bypassSteerCheck?: boolean } = {}) => {
    if (
      latest.current?.sessionId !== sessionId ||
      dock.responding ||
      sendBlocked !== null ||
      !state.connected ||
      attachmentIssue ||
      (dock.current && !redirect)
    )
      return;
    const text = draft.trim();
    if (
      (text === "" &&
        pendingAttachments.length === 0 &&
        composerReviewComments.comments.length === 0) ||
      sending
    )
      return;
    if (
      mode === "steer" &&
      steerDiffers &&
      effectiveStaged === null &&
      options.bypassSteerCheck !== true
    ) {
      setSteerChoice(selectionSignature);
      return;
    }
    setSteerChoice(null);
    const submitted = draft;
    const submittedAttachmentIds = pendingAttachments.map((entry) => entry.localId);

    await submission.run(async () => {
      try {
        const settled = await waitForAttachments();
        if (latest.current?.sessionId !== sessionId) return;
        const sentSet = new Set(submittedAttachmentIds);
        const entries = settled.filter((entry) => sentSet.has(entry.localId));
        if (entries.some((entry) => entry.status !== "ready" || entry.attachment === undefined)) {
          if (entries.some((entry) => entry.status === "pending")) {
            report("send message", new Error("Attachments are still uploading."), "send message");
          }
          return;
        }
        const attachmentIds = entries.flatMap((entry) =>
          entry.attachment === undefined ? [] : [entry.attachment.id],
        );
        if (
          text === "" &&
          attachmentIds.length === 0 &&
          composerReviewComments.comments.length === 0
        )
          return;
        if (redirect) {
          const currentIds = latest.current.pendingAttachments.map((entry) => entry.localId);
          if (
            latest.current.sessionId !== sessionId ||
            latest.current.draft !== submitted ||
            currentIds.length !== submittedAttachmentIds.length ||
            currentIds.some((id, index) => id !== submittedAttachmentIds[index]) ||
            !onDeclinePermissions ||
            effectiveStaged ||
            !ChatSendInput.safeParse({ sessionId, text, attachmentIds, mode }).success
          ) {
            dock.setNotice("Cannot send this instruction while permissions are pending.");
            return;
          }
          dock.setNotice(undefined);
          let result: ChatDeclinePermissionsOutput;
          try {
            result = await onDeclinePermissions(permissionIds);
          } catch (error) {
            refreshRequests?.();
            report("decline permissions", error);
            return;
          }
          if (latest.current?.sessionId !== sessionId) return;

          const closed = [...result.declinedIds, ...result.alreadyResolvedIds];
          dock.finish(closed);
          if (
            result.newPendingPermissionIds.length ||
            latest.current.permissionIds.some((id) => !permissionIds.includes(id)) ||
            result.failedIds.length ||
            permissionIds.some((id) => !closed.includes(id))
          ) {
            dock.setNotice(
              result.failedIds[0]?.message ??
                "Permissions changed. Review pending permissions before sending.",
            );
            refreshRequests?.();
            return;
          }
        }
        const baseWireText = inlineAttachmentsEnabled
          ? rewriteAttachmentContextIdsForSend(text, pendingAttachments)
          : text;
        const preparedReviewComments = composerReviewComments.prepareForSend(
          baseWireText,
          reviewCommentsEnabled,
        );
        const wireText = preparedReviewComments.text;
        if (effectiveStaged !== null && onSwitchProvider !== undefined) {
          await onSwitchProvider(
            effectiveStaged.target,
            wireText,
            working ? "follow-up" : "prompt",
            attachmentIds,
            preparedReviewComments.reviewComments,
          );
          onCancelStagedSwitch?.();
        } else {
          await onSend(
            wireText,
            mode,
            submitted,
            attachmentIds,
            preparedReviewComments.reviewComments,
          );
        }
        preparedReviewComments.clearSent();
        composerReviewComments.clearRetained();
        inlineAttachments.clearRetained();
        clearPendingAttachments();
        // Acceptance removes only the submitted draft: text inserted before, between or after it
        // stays. Any other in-place edit keeps the whole draft instead of losing what was written.
        setDraft((current) => draftLeftAfterSend(current, submitted) ?? current);
      } catch (error) {
        report("send message", error);
      }
    });
  };
  const abort = async () => {
    if (aborting) return;

    try {
      await onAbort();
    } catch (error) {
      report("stop turn", error);
    }
  };

  const hasContent =
    draft.trim() !== "" ||
    pendingAttachments.length > 0 ||
    composerReviewComments.comments.length > 0;
  /**
   * The primary action's one decision: an open queued edit saves, an idle turn starts, and a
   * running turn steers or queues exactly as the button's icon and tooltip say.
   */
  const submit = () => {
    if (attachmentIssue || !state.connected) return;
    if (editingQueued) {
      onSaveQueuedEdit?.();
      return;
    }
    void send(working ? (isQueuing ? "follow-up" : "steer") : "prompt");
  };
  const modifier = modifierPlatform() === "mac" ? "⌘" : "Ctrl";
  // The name stays the action while the request is in flight; `aria-busy` and the spinner say
  // that it is running, so a repeated Enter or click finds the same control.
  const submitLabel = editingQueued
    ? "Update queued message"
    : working
      ? isQueuing
        ? "Queue"
        : "Steer"
      : "Send";
  const submitTooltip =
    sending || !hasContent
      ? submitLabel
      : editingQueued
        ? "Update queued message (Enter)"
        : !working
          ? "Send message (Enter)"
          : isQueuing
            ? "Queue message (Enter)"
            : followUpOffered
              ? `Enter to steer · ${modifier}+Enter to queue`
              : "Steer (Enter)";

  const recoveryEntries = recoveryQueueEntries(snapshot.state);
  const queueActionAvailable = followUp === true && recoveryEntries.length === 0;
  return (
    <>
      {stopped?.notice}
      <LocalLinksUnavailable />
      <ChatQueueHints
        snapshot={snapshot}
        onRestoreUndelivered={onCancelQueued && restoreUndelivered}
        onDismissUndelivered={onCancelQueued && dismissUndelivered}
        onRetryQueuedSwitch={onRetryQueuedSwitch && retryQueuedSwitch}
        keepKeyboardInComposer={keepKeyboardInComposer}
      />
      {steerChoiceOpen && (
        <div
          role="group"
          aria-label="Steer choice"
          className="self-end flex max-w-sm flex-col gap-1.5 rounded-md border border-border bg-layer-02 p-2.5 text-xs shadow-floating"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            setSteerChoice(null);
            focusComposer();
          }}
        >
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1 text-muted-foreground">
              {applied === null ? (
                "Running model unknown."
              ) : (
                <>
                  The next turn is set to {nextTurnDescription}; the running turn is on{" "}
                  {runningTurnDescription}.
                </>
              )}
            </span>
            <IconButton
              label="Dismiss; keep the text"
              icon="close"
              size="icon-micro"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                keepKeyboardInComposer(event);
                setSteerChoice(null);
              }}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {applied !== null && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void send("steer", { bypassSteerCheck: true })}
              >
                Steer on {runningTurnDescription}
              </Button>
            )}
            {queueActionAvailable && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => void send("follow-up")}
              >
                Queue on {nextTurnDescription}
              </Button>
            )}
          </div>
        </div>
      )}
      <form
        aria-label="Chat message"
        className={
          dragging ? "flex flex-col gap-1.5 rounded-md ring-2 ring-ring" : "flex flex-col gap-1.5"
        }
        onDragLeave={(event) => {
          if (
            !(
              event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget)
            )
          )
            setDragging(false);
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) {
            setDragging(true);
            event.preventDefault();
          }
        }}
        onDrop={(event) => {
          setDragging(false);
          if (event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          attachFiles(event.dataTransfer.files);
        }}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ComposerSurface>
          {dock.content}
          <ComposerAttachments
            entries={inlineAttachments.visibleStripAttachments}
            blocked={attachmentBlock}
            onRetry={(entry) => {
              if (entry.sourceFile) void upload(entry);
              else fileInputRef.current?.click();
            }}
            onRemove={inlineAttachments.requestRemove}
          />
          <ChatPrompt
            sessionId={sessionId}
            composerRef={composerRef}
            draft={draft}
            skills={skills}
            includeContextReferences={
              inlineAttachmentsEnabled ||
              reviewCommentsEnabled ||
              composerReviewComments.comments.length > 0
            }
            renderContextChip={renderContextChip}
            onChange={(text, meta) => {
              setSteerChoice(null);
              dock.typed();
              inlineAttachments.reconcileDraftChange(text);
              composerReviewComments.reconcileDraftChange(text, meta);
              setDraft(text);
            }}
            onComposing={(active) => {
              dock.setComposing(active);
              autocomplete.onComposing(active);
            }}
            onSelectionChange={autocomplete.onSelectionChange}
            onKeyDown={autocomplete.onKeyDown}
            ariaControls={autocomplete.open ? autocomplete.listId : undefined}
            ariaActiveDescendant={autocomplete.activeDescendantId}
            ariaExpanded={autocomplete.open}
            onFiles={attachFiles}
            onEnter={() => submit()}
            onEscape={
              steerChoiceOpen
                ? () => {
                    setSteerChoice(null);
                    focusComposer();
                  }
                : undefined
            }
          />
          <ComposerToolbar busy={aborting || uploading}>
            {attachmentApi !== undefined && (
              <>
                <Input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  tabIndex={-1}
                  aria-hidden="true"
                  onChange={(event) => {
                    const files = event.target.files;
                    if (files !== null && files.length > 0) attachFiles(files);
                    event.target.value = "";
                  }}
                />
                <IconButton
                  label="Attach files"
                  icon="attach"
                  size="icon-sm"
                  disabledReason={attachmentBlock}
                  aria-description={attachmentBlock}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    keepKeyboardInComposer(event);
                    fileInputRef.current?.click();
                  }}
                />
              </>
            )}
            {!snapshot.loaded ? null : stopped ? (
              <ConfirmedModel
                snapshot={snapshot}
                agent={agent}
                variants={variants}
                showReasoning={showThinkingControl}
                launch={launch}
                context={modelContext}
                profileId={catalogProfileId}
                profileRevision={catalogProfileRevision}
                acpAgentId={catalogAcpAgentId}
              />
            ) : (
              <ResolvedModelName
                modelRef={runningModelRef}
                knownName={runningKnownName}
                fallbackName={runningFallbackName}
                agent={agent}
                context={modelContext}
                profileId={catalogProfileId}
                profileRevision={catalogProfileRevision}
                acpAgentId={catalogAcpAgentId}
              >
                {(name) => {
                  if (
                    name === undefined &&
                    effectiveStaged === null &&
                    (runningModelRef !== null || snapshot.items.length > 0)
                  )
                    return null;
                  return (
                    <>
                      {effectiveStaged === null ? (
                        <ModelPickerButton
                          ref={modelPickerAnchor}
                          kind={agent}
                          label={name ?? "Choose model"}
                          aria-label={`Model ${name ?? "none"}`}
                          staged={null}
                          disabled={!canChooseAgent && snapshot.state.models.length === 0}
                          onClick={onChangeModel}
                        />
                      ) : (
                        <ResolvedModelName
                          modelRef={effectiveStaged.target.model}
                          knownName={undefined}
                          agent={effectiveStaged.target.kind}
                          context={modelContext}
                          profileId={effectiveStaged.target.profileId}
                          profileRevision={effectiveStaged.target.profileRevision}
                          acpAgentId={effectiveStaged.target.acpAgentId}
                        >
                          {(stagedModelName) => {
                            const stagedLabel =
                              stagedModelName !== undefined
                                ? stagedSwitchLabel(effectiveStaged.target, {
                                    profiles: stagedProfiles,
                                    acpAgents: stagedAcpAgents,
                                    modelName: stagedModelName,
                                  })
                                : effectiveStaged.label;
                            return (
                              <ModelPickerButton
                                ref={modelPickerAnchor}
                                kind={agent}
                                label={name ?? "Choose model"}
                                aria-label={`Model ${name ?? "none"}`}
                                staged={{
                                  kind: effectiveStaged.target.kind,
                                  label: stagedLabel,
                                  tooltip: `Next turn: ${stagedLabel}`,
                                  onCancel:
                                    onCancelStagedSwitch === undefined
                                      ? undefined
                                      : () => {
                                          onCancelStagedSwitch();
                                          focusComposer();
                                        },
                                }}
                                disabled={!canChooseAgent && snapshot.state.models.length === 0}
                                onClick={onChangeModel}
                              />
                            );
                          }}
                        </ResolvedModelName>
                      )}
                      {effectiveStaged !== null ? (
                        <StagedLevelMenu
                          staged={effectiveStaged}
                          variants={effectiveStaged.target.kind === "opencode"}
                          context={modelContext}
                          pendingValue={pendingStagedLevel}
                          busy={pendingStagedLevel !== undefined}
                          anchor={reasoningPickerAnchor}
                          onChangeReasoning={onChangeReasoning}
                          onChoose={
                            onStageSwitch === undefined
                              ? undefined
                              : (value) =>
                                  chooseStagedLevel(
                                    effectiveStaged,
                                    effectiveStaged.target.kind === "opencode",
                                    value,
                                  )
                          }
                          focusComposer={focusComposer}
                        />
                      ) : showThinkingControl ? (
                        variants &&
                        levelOptions.length === 0 &&
                        chosen !== null &&
                        client !== undefined ? (
                          <CatalogVariantMenu
                            agent={agent}
                            model={chosen}
                            context={modelContext}
                            profileId={catalogProfileId}
                            profileRevision={catalogProfileRevision}
                            acpAgentId={catalogAcpAgentId}
                            levelValue={pendingLevel ?? levelValue}
                            busy={levelApplying}
                            anchor={reasoningPickerAnchor}
                            onChangeReasoning={onChangeReasoning}
                            onChoose={chooseLevel}
                            focusComposer={focusComposer}
                            label={
                              pendingLevel !== undefined
                                ? levelLabel(variants, pendingLevel)
                                : reasoning
                            }
                          />
                        ) : (
                          <ReasoningDropdown
                            variants={variants}
                            levelValue={pendingLevel ?? levelValue}
                            options={levelOptions}
                            loading={levelsLoading}
                            busy={levelApplying}
                            anchor={reasoningPickerAnchor}
                            onChangeReasoning={onChangeReasoning}
                            onChoose={chooseLevel}
                            focusComposer={focusComposer}
                            label={
                              pendingLevel !== undefined
                                ? levelLabel(variants, pendingLevel)
                                : reasoning
                            }
                          />
                        )
                      ) : null}
                    </>
                  );
                }}
              </ResolvedModelName>
            )}
            <span className="ml-auto flex items-center gap-1">
              <ChatContextMeter usage={snapshot.state.context} />
              {(stopping || stopSession) && !stopped ? (
                <Hint content={stopLabel}>
                  <span className="inline-flex">
                    <Button
                      type="button"
                      size="icon-sm"
                      aria-label={aborting || sessionStop.pending ? "Stopping…" : stopLabel}
                      disabled={aborting || sessionStop.pending}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        keepKeyboardInComposer(event);
                        if (stopSession) {
                          void sessionStop.run(async () => {
                            try {
                              await stopSession();
                            } catch (error) {
                              report("stop session", error);
                            }
                          });
                        } else void abort();
                      }}
                    >
                      <Icon name="stop" />
                    </Button>
                  </span>
                </Hint>
              ) : (
                <Hint
                  content={
                    attachmentIssue ??
                    (sendBlocked !== null && !editingQueued ? sendBlocked.message : submitTooltip)
                  }
                >
                  <span className="inline-flex">
                    <Button
                      type="submit"
                      size="icon-sm"
                      aria-label={submitLabel}
                      aria-description={attachmentIssue}
                      focusableWhenDisabled={!!attachmentIssue}
                      aria-busy={sending || undefined}
                      disabled={
                        !hasContent ||
                        dock.responding ||
                        (!!dock.current && !redirect && !editingQueued) ||
                        sending ||
                        !state.connected ||
                        !!attachmentIssue ||
                        (sendBlocked !== null && !editingQueued)
                      }
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={keepKeyboardInComposer}
                    >
                      {sending ? (
                        <Spinner />
                      ) : editingQueued ? (
                        <Icon name="status-done" />
                      ) : working && isQueuing ? (
                        <Icon name="queue" />
                      ) : working ? (
                        <Icon name="steer" />
                      ) : (
                        <Icon name="up" />
                      )}
                    </Button>
                  </span>
                </Hint>
              )}
            </span>
          </ComposerToolbar>
        </ComposerSurface>
      </form>
      {autocomplete.menu}
      {inlineAttachments.overlays}
    </>
  );
}
