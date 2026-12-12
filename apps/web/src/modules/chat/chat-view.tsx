import type { ChatStore } from "@corral/client/chat-store";
import { describeError } from "@corral/client/rpc-errors";
import {
  chatVariantMessageFailure,
  type ChatAnswer,
  type ChatAttachmentRef,
  type ChatQueueStatus,
  type ChatSwitchTarget,
  type ChatUserMessage,
} from "@corral/protocol/chat";
import type { AcpAgentDefinition, LaunchProfile } from "@corral/protocol/config";
import type { AgentKind, ChatSendMode } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type MouseEvent,
  type ReactNode,
  type SetStateAction,
  type Ref,
} from "react";
import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import {
  AgentIcon,
  Alert,
  AlertDescription,
  Button,
  ComposerSurface,
  ComposerToolbar,
  ContentLane,
  Icon,
  IconButton,
  Input,
  ModelPickerButton,
  SelectionAction,
  Textarea,
  useTruncatedText,
} from "../../common/ui/index.ts";
import { draftLeftAfterSend } from "./chat-draft.ts";
import {
  ChatAttachmentContext,
  ComposerAttachmentChip,
  type ChatAttachmentApi,
} from "./chat-attachments.tsx";
import { variantChoiceKey, variantChoiceLabel } from "../../common/chat-variants.ts";
import type { StagedProviderSwitch } from "./chat-choice-dialog.tsx";
import { stagedSwitchOf } from "./chat-choice-dialog.tsx";
import { ChatContextMeter } from "./chat-context.tsx";
import { ChatFocusContext } from "./chat-focus.ts";
import { ChatSubagentView, SubagentPill } from "./chat-subagents.tsx";
import { pendingRequest } from "./chat-rows.ts";
import {
  ChatTimeline,
  type ChatTimelineLocalRow,
  type ChatTimelineScroll,
} from "./chat-timeline.tsx";
import { insertQuote as quoteIntoDraft, type ChatTranscriptStore } from "./chat-transcript.ts";
import {
  LocalLinkFailure,
  LocalLinks,
  LocalLinksUnavailable,
  type ChatFiles,
} from "./local-links.tsx";

/** How the composer turns its text into a `chat.send` while a turn runs. */
export type ChatSend = (
  text: string,
  mode: ChatSendMode,
  submitted: string,
  attachmentIds?: string[],
) => Promise<void>;

/** A file upload in flight: the local preview is usable before its server ref exists. */
interface PendingAttachment {
  readonly ref: ChatAttachmentRef;
  readonly previewUrl: string | undefined;
}

const queueLabels: Record<ChatQueueStatus, string> = {
  queued: "Queued",
  sending: "Sending",
  accepted: "Accepted",
  undelivered: "Not sent",
  uncertain: "Delivery unknown",
  "uncertain-idle": "Delivery unknown",
  "boundary-unknown": "Turn outcome unknown",
  "boundary-unverified": "Turn outcome unknown",
  "accepted-idle": "Turn outcome unknown",
  completed: "Accepted",
};

function describeTurn(...parts: Array<string | undefined>): string {
  return parts.filter((part): part is string => part !== undefined && part !== "").join(" · ");
}

export interface ChatViewProps {
  store: ChatStore;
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
  /** This agent's model control is a named variant instead of a thinking level. */
  variants?: boolean | undefined;
  canChooseAgent: boolean;
  modelPickerAnchor?: Ref<HTMLButtonElement> | undefined;
  reasoningPickerAnchor?: Ref<HTMLButtonElement> | undefined;
  onSend: ChatSend;
  /**
   * Removes one queued message that has not started, returning its text for the composer, or
   * `null` when it had already left the queue. Absent only in harnesses that do not exercise it.
   */
  onCancelQueued?: ((id: string) => Promise<string | null>) | undefined;
  /** Shared by the button, prefix and palette; true while the abort RPC is pending. */
  aborting: boolean;
  onAbort: () => Promise<void>;
  onRespond: (requestId: string, value: ChatAnswer) => Promise<void>;
  /** Opens the model chooser; the workspace owns the dialog so the palette can open it too. */
  onChangeModel: () => void;
  /** Opens the reasoning-level chooser, likewise. */
  onChangeReasoning: () => void;
  /** Provider switch staged for the next message in this composer, if any. */
  stagedSwitch?: StagedProviderSwitch | null | undefined;
  /** Configured names for a server-restored staged target. */
  stagedProfiles?: readonly LaunchProfile[] | undefined;
  stagedAcpAgents?: Readonly<Record<string, AcpAgentDefinition>> | undefined;
  /** Cancels the staged provider switch and reverts to the current provider. */
  onCancelStagedSwitch?: (() => void) | undefined;
  /** Explicitly retries an undelivered provider-switch row with its captured payload. */
  onRetryQueuedSwitch?: ((id: string) => Promise<void>) | undefined;
  /** Executes a staged provider switch when the user submits their next message. */
  onSwitchProvider?:
    | ((
        target: ChatSwitchTarget,
        text: string,
        mode?: ChatSendMode,
        attachmentIds?: string[],
      ) => Promise<void>)
    | undefined;
  /** Retries a failed provider switch from the inline `provider-switch` divider. */
  onRetrySwitch?: (() => Promise<void>) | undefined;
  /**
   * False for the terminal-backed view: the running TUI owns model and reasoning, so the composer
   * shows only the agent-confirmed values and offers no picker.
   */
  modelControls?: boolean | undefined;
  /** False while the terminal chat cannot safely interrupt: the stop control is not offered. */
  canAbort?: boolean | undefined;
  /** False while the view cannot establish a safe target; the composer keeps text but cannot send. */
  canSend?: boolean | undefined;
  /**
   * False for the terminal-backed view: the send owner clears the original draft once per attempt,
   * so ChatView must not also clear it, and never with a replacement draft typed afterwards.
   */
  clearOnSend?: boolean | undefined;
  /** Delivery or fallback state the terminal-backed view owns, shown beside its composer. */
  deliveryNotice?: ReactNode | undefined;
  /** Locally retained sends, separate from the native transcript. */
  localRows?: readonly ChatTimelineLocalRow[] | undefined;
  /** Local links of the messages: resolved against the task's workspace by the workspace. */
  files: ChatFiles;
  /** A search hit to scroll to and highlight briefly; `seq` loads the window that contains it. */
  reveal?:
    | {
        readonly subagentId: string | null;
        readonly itemId: string;
        readonly seq: number;
        readonly nonce: number;
      }
    | undefined;
  /** Branches the conversation at this user message; the workspace resolves its seq and epoch. */
  onForkMessage?: ((item: ChatUserMessage) => void) | undefined;
  /** Opens the rewind confirmation for this user message. */
  onRewindMessage?: ((item: ChatUserMessage) => void) | undefined;
  /**
   * This session's reading row and open folds, owned by the workspace so that closing the tab and
   * coming back is not a fresh session.
   */
  memory: ChatTranscriptStore;
  autoFocus?: boolean | undefined;
  /** The child conversation shown instead of the main timeline, when the user drilled in. */
  subagentId?: string | null | undefined;
  subagentStore?: ChatStore | undefined;
  onOpenSubagent?: ((id: string) => void) | undefined;
  onCloseSubagent?: (() => void) | undefined;
  onSendSubagent?:
    | ((subagentId: string, text: string, mode: ChatSendMode) => Promise<void>)
    | undefined;
  onAbortSubagent?: ((subagentId: string) => Promise<void>) | undefined;
  onRespondSubagent?:
    | ((subagentId: string, requestId: string, value: ChatAnswer) => Promise<void>)
    | undefined;
  /**
   * Uploads and timeline previews for this structured chat. Absent in the terminal-backed view,
   * which has no attachment surface, and in harnesses that do not exercise files.
   */
  attachments?: ChatAttachmentApi | undefined;
}

/**
 * One session as chat: the 46 rem lane, the virtualized timeline, the request the agent waits on,
 * and the composer docked below the timeline. The view renders the chat store; the workspace owns
 * the connection calls, so no driver is needed here.
 */
export function ChatView({
  store,
  draft,
  onDraftChange: setDraft,
  agent,
  followUp,
  variants = false,
  canChooseAgent,
  modelPickerAnchor,
  reasoningPickerAnchor,
  onSend,
  onCancelQueued,
  aborting,
  onAbort,
  onRespond,
  onChangeModel,
  onChangeReasoning,
  stagedSwitch = null,
  stagedProfiles,
  stagedAcpAgents,
  onCancelStagedSwitch,
  onRetryQueuedSwitch,
  onSwitchProvider,
  onRetrySwitch,
  modelControls = true,
  canAbort = true,
  canSend = true,
  clearOnSend = true,
  deliveryNotice,
  localRows,
  files,
  reveal,
  onForkMessage,
  onRewindMessage,
  memory,
  autoFocus = true,
  subagentId = null,
  subagentStore,
  onOpenSubagent,
  onCloseSubagent,
  onSendSubagent,
  onAbortSubagent,
  onRespondSubagent,
  attachments: attachmentApi,
}: ChatViewProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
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
  /**
   * A search jump first loads the page that holds the hit, then hands the timeline an item to
   * reveal; doing the two in order keeps the scroll target in `rows` when it runs.
   */
  const [timelineReveal, setTimelineReveal] = useState<{ itemId: string; nonce: number }>();
  useEffect(() => {
    if (reveal === undefined || reveal.subagentId !== null) return undefined;
    let cancelled = false;
    void store.loadWindow(reveal.seq).then(() => {
      if (!cancelled) setTimelineReveal({ itemId: reveal.itemId, nonce: reveal.nonce });
    });
    return () => {
      cancelled = true;
    };
  }, [reveal, store]);
  // The composer is the next turn's choice; an answer and the running turn keep the model they
  // actually ran on, so the two are never shown as one fact.
  const nextChoice = snapshot.state.selection ?? null;
  const chosen = nextChoice?.model ?? snapshot.state.model;
  const applied = snapshot.state.model;
  const sameModel =
    chosen !== null &&
    applied !== null &&
    applied.id === chosen.id &&
    applied.provider === chosen.provider;
  const chosenName =
    chosen === null
      ? undefined
      : sameModel
        ? applied.name
        : (snapshot.state.models.find(
            (model) => model.id === chosen.id && model.provider === chosen.provider,
          )?.name ?? chosen.id);
  // A selected level the live driver has not confirmed is not what a send would use, so it is not
  // shown as the composer's level either; only a report for the chosen model can stand in for it.
  const selectionIssue = snapshot.state.selectionIssue ?? null;
  const variant = (() => {
    if (nextChoice?.variant !== undefined) return variantChoiceKey(nextChoice.variant);
    // An untouched selection leaves the native variant alone; the confirmed native value is what
    // the next turn still runs with.
    if (nextChoice === null || sameModel) return variantChoiceKey(snapshot.state.variant);
    return undefined;
  })();
  const reasoning =
    (variants
      ? variant === undefined
        ? undefined
        : variantChoiceLabel(variant)
      : selectionIssue === null
        ? nextChoice === null
          ? snapshot.state.reasoning
          : (nextChoice.level ?? (sameModel ? snapshot.state.reasoning : null))
        : sameModel
          ? snapshot.state.reasoning
          : null) ?? (variants ? "Variant" : "Thinking");
  const { observe: observeReasoning, clipped: clippedReasoning } = useTruncatedText(reasoning);
  // The read-only footer shows only a value the agent confirmed; an absent variant is not `Default`.
  const confirmedLevel = variants
    ? snapshot.state.variant !== undefined
    : snapshot.state.reasoning !== null;
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string>();
  // The bar's labels come from the live state, so a selection change cannot leave a stale promise.
  // It records the selection it was opened for; a different one hides it during render rather than
  // synchronising state from an effect.
  const [steerChoice, setSteerChoice] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => memory.read().expanded);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [uploading, setUploading] = useState(0);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Every live composer preview URL, so an unmount revokes the ones never sent or removed. */
  const previewUrls = useRef(new Set<string>());
  useEffect(
    () => () => {
      for (const url of previewUrls.current) URL.revokeObjectURL(url);
      previewUrls.current.clear();
    },
    [],
  );
  const focusAllowed = useRef(autoFocus);
  useLayoutEffect(() => {
    focusAllowed.current = autoFocus;
  }, [autoFocus]);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  /** The view reports what the end gained while it was away; the control that says so is here. */
  const [away, setAway] = useState<number | null>(null);
  const timeline = useRef<ChatTimelineScroll>(null);
  const guard = useEnterGuard();
  const request = pendingRequest(snapshot.items);
  // Only assistant text is linkified: a user's own words, reasoning and tool output stay as written.
  const texts = useMemo(
    () => snapshot.items.flatMap((item) => (item.kind === "assistant-message" ? [item.text] : [])),
    [snapshot.items],
  );
  const requestId = request?.id;
  const working = snapshot.state.turn === "working";
  // OpenCode's submit control: a running turn with nothing typed (and nothing attached) offers
  // Stop instead of Send.
  const stopping = working && draft.trim() === "" && pendingAttachments.length === 0;
  // T3's draft hero and OpenCode's new-session screen centre an empty transcript's composer; a
  // chat with history keeps it docked at the lane's end.
  const empty = snapshot.items.length === 0 && (localRows?.length ?? 0) === 0;
  // A driver that does not declare follow-ups gets steer from both Enter and the chord; the chord
  // reaches follow-up only for the drivers that do (`chat.capabilities`, protocol 10).
  const followUpOffered = followUp !== false;

  const focusComposer = useCallback(() => composerRef.current?.focus(), []);

  const addFiles = useCallback(
    async (files: Iterable<File>) => {
      if (attachmentApi === undefined) return;
      const list = [...files].filter((file) => file.size > 0);
      if (list.length === 0) return;
      setFailure(undefined);
      setUploading((count) => count + list.length);
      await Promise.all(
        list.map(async (file) => {
          const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
          try {
            const ref = await attachmentApi.upload(file);
            if (previewUrl !== undefined) previewUrls.current.add(previewUrl);
            setPendingAttachments((current) => [...current, { ref, previewUrl }]);
          } catch (error) {
            if (previewUrl !== undefined) URL.revokeObjectURL(previewUrl);
            setFailure(describeError(error));
          } finally {
            setUploading((count) => Math.max(0, count - 1));
          }
        }),
      );
    },
    [attachmentApi],
  );

  const removePendingAttachment = useCallback((index: number) => {
    setPendingAttachments((current) => {
      const removed = current[index];
      if (removed?.previewUrl !== undefined) {
        URL.revokeObjectURL(removed.previewUrl);
        previewUrls.current.delete(removed.previewUrl);
      }
      return current.filter((_, candidate) => candidate !== index);
    });
  }, []);

  const clearPendingAttachments = useCallback(() => {
    setPendingAttachments((current) => {
      for (const entry of current) {
        if (entry.previewUrl === undefined) continue;
        URL.revokeObjectURL(entry.previewUrl);
        previewUrls.current.delete(entry.previewUrl);
      }
      return [];
    });
  }, []);
  /** The dock's right inset is the scrollbar gutter the transcript's scroller reserved. */
  const reportScrollbar = useCallback((width: number) => {
    rootRef.current?.style.setProperty("--chat-scrollbar", `${width}px`);
  }, []);
  const focusAfterAnswer = useCallback(
    (answeredId: string) => {
      if (
        !store
          .getSnapshot()
          .items.some(
            (item) =>
              item.kind === "user-request" && item.status === "pending" && item.id !== answeredId,
          )
      )
        focusComposer();
    },
    [focusComposer, store],
  );

  /**
   * A fold is the user's own disclosure: it opens and closes here and the session's memory keeps
   * the answer, so the same folds are open after a tab switch.
   */
  const toggleFold = useCallback((key: string) => setExpanded(memory.toggle(key)), [memory]);

  /**
   * Quoting a selection puts a Markdown blockquote at the composer's caret and leaves the caret on
   * the line below it, where the comment goes. Corral v1 sends plain Markdown, so no protocol field
   * carries the quote.
   */
  const quoteSelection = useCallback(
    (text: string) => {
      const field = composerRef.current;
      const selection =
        field === null ? undefined : { start: field.selectionStart, end: field.selectionEnd };
      const { text: next, caret } = quoteIntoDraft(draft, selection, text);
      setDraft(next);
      requestAnimationFrame(() => {
        const composer = composerRef.current;
        if (composer === null) return;
        composer.focus();
        composer.setSelectionRange(caret, caret);
      });
    },
    [draft, setDraft],
  );

  // A keyboard activation has the button focused; move the keyboard back before the action
  // disables it, because Chromium drops a disabled button's focus to <body>. A pointer press
  // never focuses the button (`onMouseDown` below), so focus stays where the user left it.
  const keepKeyboardInComposer = (event: MouseEvent<HTMLButtonElement>) => {
    if (document.activeElement === event.currentTarget) focusComposer();
  };

  // A request takes the keyboard; the composer takes it back only when no request remains.
  useEffect(() => {
    if (!focusAllowed.current || document.activeElement?.getAttribute("role") === "tab") return;
    if (requestId === undefined) focusComposer();
    else composerRef.current?.blur();
  }, [requestId, focusComposer]);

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
  const nextLevelKey = variants
    ? nextChoice?.variant === undefined
      ? undefined
      : variantChoiceKey(nextChoice.variant)
    : (nextChoice?.level ?? undefined);
  const runningLevelKey = variants
    ? variantChoiceKey(snapshot.state.variant)
    : (snapshot.state.reasoning ?? undefined);
  const levelText = (key: string | undefined) =>
    key === undefined ? undefined : variants ? variantChoiceLabel(key) : key;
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

  /**
   * A cancelled row's text returns only to an empty composer; writing over a draft would lose the
   * user's newer words, so an occupied one keeps them and the cancelled text is discarded.
   */
  const cancelQueued = async (id: string) => {
    if (onCancelQueued === undefined) return;
    setFailure(undefined);
    try {
      const text = await onCancelQueued(id);
      if (text === null) return;
      setDraft((current) => (current === "" ? text : current));
      focusComposer();
    } catch (error) {
      setFailure(describeError(error));
    }
  };

  /** An undelivered switch is retried only by this explicit action, with its captured payload. */
  const retryQueuedSwitch = async (id: string) => {
    if (onRetryQueuedSwitch === undefined) return;
    setFailure(undefined);
    try {
      await onRetryQueuedSwitch(id);
    } catch (error) {
      setFailure(describeError(error));
    }
  };

  const send = async (mode: ChatSendMode, options: { bypassSteerCheck?: boolean } = {}) => {
    if (!canSend) return;
    const text = draft.trim();
    const attachmentIds = pendingAttachments.map((attachment) => attachment.ref.id);
    if ((text === "" && attachmentIds.length === 0) || sending || uploading > 0) return;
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
    setSending(true);
    setFailure(undefined);
    try {
      if (effectiveStaged !== null && onSwitchProvider !== undefined) {
        await onSwitchProvider(
          effectiveStaged.target,
          text,
          working ? "follow-up" : "prompt",
          attachmentIds,
        );
        onCancelStagedSwitch?.();
      } else {
        await onSend(text, mode, submitted, attachmentIds);
      }
      clearPendingAttachments();
      if (clearOnSend) {
        // Acceptance removes only the submitted draft: text inserted before, between or after it
        // stays. Any other in-place edit keeps the whole draft instead of losing what was written.
        setDraft((current) => draftLeftAfterSend(current, submitted) ?? current);
      }
    } catch (error) {
      // A refused send keeps the text and its attachments, so the user does not type or pick again.
      setFailure(describeError(error));
    } finally {
      setSending(false);
    }
  };

  const abort = async () => {
    if (aborting) return;
    setFailure(undefined);
    try {
      await onAbort();
    } catch (error) {
      setFailure(describeError(error));
    }
  };

  // Every row still in the server's queue is shown with the selection it captured; a stream from
  // before the queue became the server's has only texts, which cannot be addressed for cancelling.
  const queueEntries: Array<{
    id: string | undefined;
    text: string;
    status: ChatQueueStatus;
    variant?: string | undefined;
    switchTarget?: ChatSwitchTarget | undefined;
    attachmentCount: number;
  }> =
    snapshot.state.queue === undefined
      ? snapshot.state.followUp.map((text) => ({
          id: undefined,
          text,
          status: "queued",
          attachmentCount: 0,
        }))
      : snapshot.state.queue
          .filter((entry) => entry.status !== "completed")
          .map((entry) => ({
            id: entry.id,
            text: entry.text,
            status: entry.status,
            variant:
              entry.selection?.variant?.kind === "named" ? entry.selection.variant.name : undefined,
            switchTarget: entry.switchTarget,
            attachmentCount: entry.attachmentIds?.length ?? 0,
          }));
  const waitingForDelivery =
    snapshot.state.turn !== "working" &&
    queueEntries.some((entry) => entry.status === "sending" || entry.status === "accepted");
  const queueActionAvailable =
    followUp === true &&
    selectionIssue === null &&
    !queueEntries.some((entry) =>
      [
        "uncertain",
        "uncertain-idle",
        "boundary-unknown",
        "boundary-unverified",
        "accepted-idle",
      ].includes(entry.status),
    );
  const hints =
    snapshot.state.steering.length + queueEntries.length > 0 || waitingForDelivery ? (
      <div
        role="region"
        aria-label={[
          ...new Set([
            ...(snapshot.state.steering.length > 0 ? ["Steering"] : []),
            ...queueEntries.map((entry) => queueLabels[entry.status]),
          ]),
        ].join(", ")}
        tabIndex={0}
        className="chat-message-hints flex flex-col gap-0.5 focus-visible:outline focus-visible:outline-ring"
      >
        {waitingForDelivery && (
          <p role="status" className="m-0 text-xs text-muted-foreground">
            Waiting for the previous message and turn to be confirmed. Later turns are paused.
          </p>
        )}
        {snapshot.state.steering.map((text, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- duplicates are allowed
          <p key={`steer-${index}`} className="m-0 truncate text-xs text-muted-foreground">
            Steering: {text}
          </p>
        ))}
        {queueEntries.map((entry, index) => {
          const canCancel =
            (entry.status === "queued" ||
              (entry.status === "undelivered" && entry.switchTarget === undefined)) &&
            entry.id !== undefined &&
            onCancelQueued !== undefined;
          const variantFailure =
            entry.status === "undelivered" && entry.id !== undefined && entry.variant !== undefined
              ? snapshot.items.find(
                  (item) =>
                    item.kind === "error" &&
                    item.id === `chat:queue:${entry.id}` &&
                    (item.text === chatVariantMessageFailure(entry.variant!, "unconfirmed") ||
                      item.text === chatVariantMessageFailure(entry.variant!, "unavailable")),
                )
              : undefined;
          return (
            <div key={entry.id ?? `follow-${index}`} className="flex min-w-0 flex-col">
              {variantFailure?.kind === "error" && (
                <p role="status" className="m-0 text-xs text-muted-foreground">
                  {variantFailure.text}
                </p>
              )}
              <div className="flex min-w-0 items-start gap-1">
                <p className="m-0 min-w-0 flex-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
                  {queueLabels[entry.status]}: {entry.text}
                  {entry.attachmentCount > 0
                    ? ` (${entry.attachmentCount} ${entry.attachmentCount === 1 ? "file" : "files"})`
                    : ""}
                </p>
                {entry.status === "undelivered" &&
                  entry.switchTarget !== undefined &&
                  entry.id !== undefined &&
                  onRetryQueuedSwitch !== undefined && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        keepKeyboardInComposer(event);
                        void retryQueuedSwitch(entry.id!);
                      }}
                    >
                      Retry switch
                    </Button>
                  )}
                <IconButton
                  label="Cancel this queued message"
                  tooltip={canCancel ? undefined : queueLabels[entry.status]}
                  icon="close"
                  size="icon-micro"
                  disabled={!canCancel}
                  focusableWhenDisabled
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    keepKeyboardInComposer(event);
                    void cancelQueued(entry.id!);
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    ) : undefined;

  const openSubagent =
    subagentId === null || subagentId === undefined
      ? undefined
      : snapshot.subagents.find((entry) => entry.id === subagentId);
  if (openSubagent !== undefined && subagentStore !== undefined && onCloseSubagent !== undefined) {
    return (
      <ChatSubagentView
        subagent={openSubagent}
        store={subagentStore}
        files={files}
        onBack={onCloseSubagent}
        onSend={onSendSubagent}
        onAbort={onAbortSubagent}
        onRespond={onRespondSubagent}
        reveal={
          reveal?.subagentId === openSubagent.id
            ? { itemId: reveal.itemId, seq: reveal.seq, nonce: reveal.nonce }
            : undefined
        }
      />
    );
  }

  const view = (
    <LocalLinks files={files} texts={texts}>
      {/* The transcript sits above the composer's dock, as in OpenCode's session screen: nothing
          scrolls under the composer, so its surface needs no backdrop and nothing shows beside
          it. The rows keep the pane's width for the scrollbar and the lane inside. The list stays
          mounted while the transcript is empty, so a first message appends in reading order. */}
      <div ref={rootRef} className="relative flex h-full min-h-0 flex-col">
        <div className="min-h-0 min-w-0 flex-1" ref={transcriptRef}>
          <ChatFocusContext.Provider value={focusAllowed}>
            <ChatTimeline
              items={snapshot.items}
              localRows={localRows}
              turn={snapshot.state.turn}
              turnStartedAt={snapshot.state.turnStartedAt}
              turnEndedAt={snapshot.state.turnEndedAt}
              waiting={request !== undefined}
              requestId={request?.id}
              onScrollbarWidth={reportScrollbar}
              memory={memory}
              expanded={expanded}
              onToggleFold={toggleFold}
              onRespond={onRespond}
              onAnswered={focusAfterAnswer}
              onFailure={setFailure}
              onAway={setAway}
              scrollToEnd={timeline}
              hasOlder={snapshot.hasOlder}
              loadingOlder={snapshot.loadingOlder}
              onLoadOlder={() => void store.loadOlder()}
              onRetrySwitch={onRetrySwitch}
              subagents={snapshot.subagents}
              onOpenSubagent={onOpenSubagent}
              reveal={timelineReveal}
              onForkMessage={onForkMessage}
              onRewindMessage={onRewindMessage}
            />
          </ChatFocusContext.Provider>
        </div>
        <div
          className={
            empty
              ? "pointer-events-none absolute inset-0 flex items-center justify-center px-4"
              : "chat-composer-dock flex justify-center pt-2 pb-3"
          }
        >
          <ContentLane className="pointer-events-auto relative gap-2">
            {snapshot.subagents.length > 0 && onOpenSubagent !== undefined && (
              <SubagentPill subagents={snapshot.subagents} onOpen={onOpenSubagent} />
            )}
            {snapshot.failure !== null && (
              <Alert variant="destructive">
                <AlertDescription>{snapshot.failure.message}</AlertDescription>
              </Alert>
            )}
            {deliveryNotice}
            {failure !== undefined && (
              <p className="m-0 text-sm text-destructive" role="alert">
                {failure}
              </p>
            )}
            <LocalLinkFailure />
            <LocalLinksUnavailable />
            {/* It floats at the composer's top edge (T3's `ScrollToEndButton`) rather than taking a
                row of the dock: a row would enter the transcript's reading order and move the edge
                it stands in front of. */}
            {away !== null && request === undefined && (
              <div className="absolute bottom-full left-1/2 mb-2 flex -translate-x-1/2">
                <Button
                  variant="floating"
                  aria-label={
                    away === 0
                      ? "Scroll to end"
                      : `Scroll to end, ${away} new ${away === 1 ? "row" : "rows"}`
                  }
                  // A press returns the view; it does not choose the row the user is reading.
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    const focus = timeline.current?.scrollToEnd() ?? null;
                    // The control goes away as the follow is taken again, so a press from the
                    // keyboard hands the keys to the transcript instead of dropping them on the body.
                    if (event.currentTarget === document.activeElement) {
                      focus?.focus({ preventScroll: true });
                    }
                  }}
                >
                  <Icon name="down" />
                  {away === 0 ? null : <span>{away} new</span>}
                </Button>
              </div>
            )}
            {hints}
            {effectiveStaged !== null && (
              <div
                role="status"
                aria-label="Staged provider switch"
                className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground"
              >
                <AgentIcon kind={effectiveStaged.target.kind} size="chrome" />
                <span className="min-w-0 truncate">
                  Next turn:{" "}
                  <span
                    className="font-medium text-foreground"
                    title={[
                      effectiveStaged.target.model?.provider,
                      effectiveStaged.target.model?.id,
                    ]
                      .filter(Boolean)
                      .join("/")}
                  >
                    {effectiveStaged.label}
                  </span>
                </span>
                {onCancelStagedSwitch !== undefined && (
                  <span className="ml-auto">
                    <IconButton
                      label="Cancel provider switch"
                      icon="close"
                      size="icon-micro"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        keepKeyboardInComposer(event);
                        onCancelStagedSwitch();
                      }}
                    />
                  </span>
                )}
              </div>
            )}
            {steerChoiceOpen && (
              <div
                role="group"
                aria-label="Steer choice"
                className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1.5 text-xs"
              >
                <span className="min-w-0 text-muted-foreground">
                  {applied === null ? (
                    "Running model unknown."
                  ) : (
                    <>
                      The next turn is set to {nextTurnDescription}; the running turn is on{" "}
                      {runningTurnDescription}.
                    </>
                  )}
                </span>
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
                <span className="ml-auto">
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
                </span>
              </div>
            )}
            <form
              aria-label="Chat message"
              className="flex flex-col gap-1.5"
              onDragOver={(event) => {
                if (attachmentApi !== undefined && event.dataTransfer.types.includes("Files")) {
                  event.preventDefault();
                }
              }}
              onDrop={(event) => {
                if (attachmentApi === undefined || event.dataTransfer.files.length === 0) return;
                event.preventDefault();
                void addFiles(event.dataTransfer.files);
              }}
              onSubmit={(event) => {
                event.preventDefault();
                void send(working ? "steer" : "prompt");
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
                  ref={composerRef}
                  layout="chat"
                  aria-label="Message"
                  placeholder="Ask anything…"
                  rows={2}
                  spellCheck={false}
                  value={draft}
                  onChange={(event) => {
                    setSteerChoice(null);
                    setDraft(event.target.value);
                  }}
                  onPaste={(event) => {
                    if (attachmentApi === undefined) return;
                    const files = event.clipboardData.files;
                    if (files.length === 0) return;
                    event.preventDefault();
                    void addFiles(files);
                  }}
                  onCompositionStart={guard.start}
                  onCompositionEnd={guard.end}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") {
                      guard.noteKey(event.key);
                      return;
                    }
                    // An IME commit is not a send, in either platform ordering.
                    if (guard.isComposition(event)) {
                      guard.consume();
                      event.preventDefault();
                      return;
                    }
                    // Shift+Enter stays a newline; the textarea's own default does that.
                    if (event.shiftKey) return;
                    event.preventDefault();
                    if (!canSend) return;
                    if (!working) void send("prompt");
                    else if (followUpOffered && (event.metaKey || event.ctrlKey))
                      void send("follow-up");
                    else void send("steer");
                  }}
                />
                <ComposerToolbar busy={aborting || uploading > 0}>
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
                          if (files !== null && files.length > 0) void addFiles(files);
                          event.target.value = "";
                        }}
                      />
                      <IconButton
                        label="Attach files"
                        icon="attach"
                        size="icon-sm"
                        disabled={!canSend || sending}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          keepKeyboardInComposer(event);
                          fileInputRef.current?.click();
                        }}
                      />
                    </>
                  )}
                  {modelControls ? (
                    <ModelPickerButton
                      ref={modelPickerAnchor}
                      kind={agent}
                      label={chosenName ?? "Choose model"}
                      aria-label={`Model ${chosenName ?? "none"}`}
                      disabled={!canChooseAgent && snapshot.state.models.length === 0}
                      onClick={onChangeModel}
                    />
                  ) : (
                    snapshot.state.model !== null && (
                      <span
                        className="flex items-center gap-1.5 px-2 text-sm text-muted-foreground"
                        aria-label={`Model ${snapshot.state.model.name}, confirmed by the agent`}
                      >
                        <AgentIcon kind={agent} size="chrome" />
                        <span className="max-w-48 truncate">{snapshot.state.model.name}</span>
                      </span>
                    )
                  )}
                  {modelControls ? (
                    <Button
                      ref={reasoningPickerAnchor}
                      variant="ghost"
                      size="sm"
                      aria-label={
                        variants
                          ? `Variant ${reasoning}`
                          : reasoning === "Thinking"
                            ? reasoning
                            : `Reasoning ${reasoning}`
                      }
                      onClick={onChangeReasoning}
                    >
                      <span
                        ref={observeReasoning}
                        className="min-w-0 truncate"
                        title={clippedReasoning ? reasoning : undefined}
                      >
                        {reasoning}
                      </span>
                    </Button>
                  ) : (
                    confirmedLevel && (
                      <span
                        className="px-2 text-sm text-muted-foreground"
                        aria-label={
                          variants
                            ? `Variant ${reasoning}, confirmed by the agent`
                            : `Reasoning ${reasoning}, confirmed by the agent`
                        }
                      >
                        {reasoning}
                      </span>
                    )
                  )}
                  <span className="ml-auto flex items-center gap-1">
                    {snapshot.state.context !== null && (
                      <ChatContextMeter usage={snapshot.state.context} />
                    )}
                    {/* One control with two states, as OpenCode's composer submit: a stop square
                        while a turn runs and nothing is typed, the send arrow once there is text. */}
                    {stopping && canAbort ? (
                      <Button
                        type="button"
                        size="icon-sm"
                        aria-label={aborting ? "Stopping…" : "Stop"}
                        disabled={aborting}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          keepKeyboardInComposer(event);
                          void abort();
                        }}
                      >
                        <Icon name="stop" />
                      </Button>
                    ) : (
                      <Button
                        type="submit"
                        size="icon-sm"
                        aria-label={working ? "Steer" : "Send"}
                        disabled={
                          !canSend ||
                          (draft.trim() === "" && pendingAttachments.length === 0) ||
                          sending ||
                          uploading > 0
                        }
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={keepKeyboardInComposer}
                      >
                        <Icon name="up" />
                      </Button>
                    )}
                  </span>
                </ComposerToolbar>
              </ComposerSurface>
            </form>
          </ContentLane>
        </div>
      </div>
      <SelectionAction
        scope={transcriptRef}
        label="Quote"
        ariaLabel="Quote selection"
        onSelect={quoteSelection}
      />
    </LocalLinks>
  );
  return attachmentApi === undefined ? (
    view
  ) : (
    <ChatAttachmentContext.Provider value={attachmentApi}>{view}</ChatAttachmentContext.Provider>
  );
}
