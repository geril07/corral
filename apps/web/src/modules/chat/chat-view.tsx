import type { ChatStore } from "@corral/client/chat-store";
import { describeError } from "@corral/client/rpc-errors";
import type { ChatAnswer } from "@corral/protocol/chat";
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
  type SetStateAction,
  type Ref,
} from "react";
import { useEnterGuard } from "../../common/hooks/use-enter-guard.ts";
import {
  Alert,
  AlertDescription,
  Button,
  ComposerSurface,
  ComposerToolbar,
  ContentLane,
  Icon,
  ModelPickerButton,
  SelectionAction,
  Textarea,
  useTruncatedText,
} from "../../common/ui/index.ts";
import { draftLeftAfterSend } from "./chat-draft.ts";
import { variantChoiceKey, variantChoiceLabel } from "../../common/chat-variants.ts";
import { ChatContextMeter } from "./chat-context.tsx";
import { ChatFocusContext } from "./chat-focus.ts";
import { pendingRequest } from "./chat-rows.ts";
import { ChatTimeline, type ChatTimelineScroll } from "./chat-timeline.tsx";
import { insertQuote as quoteIntoDraft, type ChatTranscriptStore } from "./chat-transcript.ts";
import {
  LocalLinkFailure,
  LocalLinks,
  LocalLinksUnavailable,
  type ChatFiles,
} from "./local-links.tsx";

/** How the composer turns its text into a `chat.send` while a turn runs. */
export type ChatSend = (text: string, mode: ChatSendMode) => Promise<void>;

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
  /** Shared by the button, prefix and palette; true while the abort RPC is pending. */
  aborting: boolean;
  onAbort: () => Promise<void>;
  onRespond: (requestId: string, value: ChatAnswer) => Promise<void>;
  /** Opens the model chooser; the workspace owns the dialog so the palette can open it too. */
  onChangeModel: () => void;
  /** Opens the reasoning-level chooser, likewise. */
  onChangeReasoning: () => void;
  /** Local links of the messages: resolved against the task's workspace by the workspace. */
  files: ChatFiles;
  /**
   * This session's reading row and open folds, owned by the workspace so that closing the tab and
   * coming back is not a fresh session.
   */
  memory: ChatTranscriptStore;
  autoFocus?: boolean | undefined;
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
  aborting,
  onAbort,
  onRespond,
  onChangeModel,
  onChangeReasoning,
  files,
  memory,
  autoFocus = true,
}: ChatViewProps) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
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
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [steerChoice, setSteerChoice] = useState<{
    text: string;
    applied: string;
    selected: string;
  } | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => memory.read().expanded);
  const composerRef = useRef<HTMLTextAreaElement>(null);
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
  // OpenCode's submit control: a running turn with nothing typed offers Stop instead of Send.
  const stopping = working && draft.trim() === "";
  // T3's draft hero and OpenCode's new-session screen centre an empty transcript's composer; a
  // chat with history keeps it docked at the lane's end.
  const empty = snapshot.items.length === 0;
  // A driver that does not declare follow-ups gets steer from both Enter and the chord; the chord
  // reaches follow-up only for the drivers that do (`chat.capabilities`, protocol 10).
  const followUpOffered = followUp !== false;

  const focusComposer = useCallback(() => composerRef.current?.focus(), []);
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
  const steerDiffers =
    working &&
    nextChoice !== null &&
    ((!sameModel &&
      (nextChoice.model.id !== applied?.id || nextChoice.model.provider !== applied?.provider)) ||
      (!variants && nextChoice.level !== null && nextChoice.level !== snapshot.state.reasoning) ||
      (variants &&
        nextChoice.variant !== undefined &&
        variantChoiceKey(nextChoice.variant) !== variantChoiceKey(snapshot.state.variant)));
  const send = async (mode: ChatSendMode, options: { bypassSteerCheck?: boolean } = {}) => {
    const text = draft.trim();
    if (text === "" || sending) return;
    if (mode === "steer" && steerDiffers && options.bypassSteerCheck !== true) {
      setSteerChoice({
        text,
        applied: applied?.name ?? applied?.id ?? "the running model",
        selected: chosenName ?? nextChoice?.model.id ?? "the selected model",
      });
      return;
    }
    setSteerChoice(null);
    const submitted = draft;
    setSending(true);
    setFailure(undefined);
    try {
      await onSend(text, mode);
      // Acceptance removes only the submitted draft: text inserted before, between or after it
      // stays. Any other in-place edit keeps the whole draft instead of losing what was written.
      setDraft((current) => draftLeftAfterSend(current, submitted) ?? current);
    } catch (error) {
      // A refused send keeps the text, so the user does not type it again.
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

  const hints =
    snapshot.state.steering.length + snapshot.state.followUp.length > 0 ||
    (snapshot.state.turn !== "working" &&
      snapshot.state.queue?.some(
        (entry) => entry.status === "sending" || entry.status === "accepted",
      )) ? (
      <div className="flex flex-col gap-0.5">
        {snapshot.state.turn !== "working" &&
          snapshot.state.queue?.some(
            (entry) => entry.status === "sending" || entry.status === "accepted",
          ) && (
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
        {snapshot.state.followUp.map((text, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- duplicates are allowed
          <p key={`follow-${index}`} className="m-0 truncate text-xs text-muted-foreground">
            Queued: {text}
          </p>
        ))}
      </div>
    ) : undefined;

  return (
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
            {snapshot.failure !== null && (
              <Alert variant="destructive">
                <AlertDescription>{snapshot.failure.message}</AlertDescription>
              </Alert>
            )}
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
            {steerChoice !== null && (
              <div
                role="group"
                aria-label="Steer choice"
                className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1.5 text-xs"
              >
                <span className="min-w-0 text-muted-foreground">
                  The next turn is set to {steerChoice.selected}, not the running model.
                </span>
                {applied !== null && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void send("steer", { bypassSteerCheck: true })}
                  >
                    Steer on {steerChoice.applied}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => void send("follow-up")}
                >
                  Queue on {steerChoice.selected}
                </Button>
              </div>
            )}
            <form
              aria-label="Chat message"
              className="flex flex-col gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                void send(working ? "steer" : "prompt");
              }}
            >
              <ComposerSurface>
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
                    if (!working) void send("prompt");
                    else if (followUpOffered && (event.metaKey || event.ctrlKey))
                      void send("follow-up");
                    else void send("steer");
                  }}
                />
                <ComposerToolbar busy={aborting}>
                  <ModelPickerButton
                    ref={modelPickerAnchor}
                    kind={agent}
                    label={chosenName ?? "Choose model"}
                    aria-label={`Model ${chosenName ?? "none"}`}
                    disabled={!canChooseAgent && snapshot.state.models.length === 0}
                    onClick={onChangeModel}
                  />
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
                  <span className="ml-auto flex items-center gap-1">
                    {snapshot.state.context !== null && (
                      <ChatContextMeter usage={snapshot.state.context} />
                    )}
                    {/* One control with two states, as OpenCode's composer submit: a stop square
                        while a turn runs and nothing is typed, the send arrow once there is text. */}
                    {stopping ? (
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
                        disabled={draft.trim() === "" || sending}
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
}
