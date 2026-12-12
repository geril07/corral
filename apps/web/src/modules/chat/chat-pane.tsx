import type { ChatStoreSnapshot } from "@corral/client/chat-state";
import type { ChatStore } from "@corral/client/chat-store";
import {
  useCallback,
  useLayoutEffect,
  useEffect,
  useRef,
  useMemo,
  useState,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
} from "react";
import { Button, ContentLane, Icon, SelectionAction } from "../../common/ui/index.ts";
import { LocalLinks, type ChatFiles } from "./local-links.tsx";
import type { ChatTimelineScroll } from "./chat-timeline.tsx";
import { ChatFocusContext } from "./chat-focus.ts";
import { pendingRequest } from "./chat-rows.ts";
import { insertQuote as quoteIntoDraft, type ChatTranscriptStore } from "./chat-transcript.ts";

export function useChatPane(
  store: ChatStore,
  snapshot: ChatStoreSnapshot,
  memory: ChatTranscriptStore,
  autoFocus: boolean,
  draft: string,
  setDraft: Dispatch<SetStateAction<string>>,
) {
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
  const request = pendingRequest(snapshot.items);
  // Only assistant text is linkified: a user's own words, reasoning and tool output stay as written.
  const texts = useMemo(
    () => snapshot.items.flatMap((item) => (item.kind === "assistant-message" ? [item.text] : [])),
    [snapshot.items],
  );
  const requestId = request?.id;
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
  // A request takes the keyboard; the composer takes it back only when no request remains.
  useEffect(() => {
    if (!focusAllowed.current || document.activeElement?.getAttribute("role") === "tab") return;
    if (requestId === undefined) focusComposer();
    else composerRef.current?.blur();
  }, [requestId, focusComposer]);

  return {
    rootRef,
    transcriptRef,
    focusAllowed,
    texts,
    quoteSelection,
    away,
    timeline,
    composerRef,
    focusComposer,
    timelineProps: {
      items: snapshot.items,
      turn: snapshot.state.turn,
      turnStartedAt: snapshot.state.turnStartedAt,
      turnEndedAt: snapshot.state.turnEndedAt,
      waiting: request !== undefined,
      requestId,
      onScrollbarWidth: reportScrollbar,
      memory,
      expanded,
      onToggleFold: toggleFold,
      onAnswered: focusAfterAnswer,
      onAway: setAway,
      scrollToEnd: timeline,
      hasOlder: snapshot.hasOlder,
      loadingOlder: snapshot.loadingOlder,
      onLoadOlder: () => void store.loadOlder(),
    },
  };
}

export function ChatPane({
  pane,
  files,
  empty,
  transcript,
  children,
}: {
  pane: ReturnType<typeof useChatPane>;
  files: ChatFiles;
  empty: boolean;
  transcript: ReactNode;
  children: ReactNode;
}) {
  const { rootRef, transcriptRef, focusAllowed, texts, quoteSelection, away, timeline } = pane;
  return (
    <LocalLinks files={files} texts={texts}>
      {/* The transcript sits above the composer's dock, as in OpenCode's session screen: nothing
          scrolls under the composer, so its surface needs no backdrop and nothing shows beside
          it. The rows keep the pane's width for the scrollbar and the lane inside. The list stays
          mounted while the transcript is empty, so a first message appends in reading order. */}
      <div ref={rootRef} className="relative flex h-full min-h-0 flex-col">
        <div className="min-h-0 min-w-0 flex-1" ref={transcriptRef}>
          <ChatFocusContext.Provider value={focusAllowed}>{transcript}</ChatFocusContext.Provider>
        </div>
        <div
          className={
            empty
              ? "pointer-events-none absolute inset-0 flex items-center justify-center px-4"
              : "chat-composer-dock flex justify-center pt-2 pb-3"
          }
        >
          <ContentLane className="pointer-events-auto relative gap-2">
            {/* It floats at the composer's top edge (T3's `ScrollToEndButton`) rather than taking a
                row of the dock: a row would enter the transcript's reading order and move the edge
                it stands in front of. */}
            {away !== null && !pane.timelineProps.waiting && (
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
            {children}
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
