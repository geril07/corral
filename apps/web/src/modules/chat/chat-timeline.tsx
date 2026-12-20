import type { ChatFailure } from "@corral/client/chat-state";
import { describeChatError } from "@corral/client/rpc-errors";
import { markSearch } from "./chat-find.ts";
import type {
  ChatItem,
  ChatStartupPhase,
  ChatSubagentDescriptor,
  ChatTurnState,
  ChatAssistantMessage,
  ChatUserMessage,
} from "@corral/protocol/chat";
import type { AgentKind } from "@corral/protocol/rpc";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { Button, ContentLane } from "../../common/ui/index.ts";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
  type ReactNode,
} from "react";
import { chatRows, terminalAssistantIds, type ChatRow } from "./chat-rows.ts";
import { TranscriptRow } from "./chat-items.tsx";
import type { OpenSubagentById } from "./subagent-row.tsx";
import type { ChatTranscriptStore } from "./chat-transcript.ts";

/** Motion is the user's setting: an animated jump is a courtesy, never a movement to impose. */
function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface ChatTimelineProps {
  items: readonly ChatItem[];
  /** Device-local rows are never part of the native transcript. */
  localRows?: readonly ChatTimelineLocalRow[] | undefined;
  /** The last turn is live while the session works; every turn before it has settled. */
  turn: ChatTurnState;
  /** When the server saw the current turn enter `working`; `null` before the first turn. */
  turnStartedAt: number | null;
  /** When it left `working`; `null` while it runs and before the first turn. */
  turnEndedAt: number | null;
  /** Intermediate provider startup phase while the driver is starting or connecting. */
  startupPhase?: ChatStartupPhase | null | undefined;
  /** True while a sent message is actively being handed off to the driver before `working`. */
  dispatching?: boolean | undefined;
  /** Session provider kind for the startup indicator icon. */
  agent?: AgentKind | undefined;
  /** Display name of the provider for the startup indicator copy. */
  providerName?: string | undefined;
  /** The agent is waiting on the user, so no work is happening and a reasoning row is not live. */
  waiting: boolean;
  /** The scroller's scrollbar width, so the composer's dock can reserve the same gutter. */
  onScrollbarWidth?: (width: number) => void;
  /** This session's reading row and open folds; the workspace keeps them across a tab switch. */
  memory: ChatTranscriptStore;
  /** The folds the user opened in this session. */
  expanded: ReadonlySet<string>;
  onToggleFold: (key: string) => void;
  /**
   * The rows that arrived since the follow was released, or `null` while it holds. The control
   * that says so floats at the composer's top edge, which is the pane's to draw (`ScrollToEndButton`
   * in T3's `TimelineOverlays.tsx`), so the view reports the count and keeps the action.
   */
  onAway: (away: number | null) => void;
  /** That control's action; the view owns the list, so it owns the way back to the end. */
  scrollToEnd?: Ref<ChatTimelineScroll> | undefined;
  /** A short transcript rests against its last row; a child chat reads from the top instead. */
  alignEnd?: boolean | undefined;
  /** Whether older persisted items exist above the currently loaded window. */
  hasOlder?: boolean | undefined;
  /** True while an older page fetch is in flight. */
  loadingOlder?: boolean | undefined;
  /** Inline failure from the last attempt to load older persisted items. */
  olderFailure?: ChatFailure | null | undefined;
  /** Loads the next older page of persisted items when scrolled near the top. */
  onLoadOlder?: (() => Promise<void> | void) | undefined;
  /** Retries a failed provider switch inline from its divider. */
  onRetrySwitch?: (() => Promise<void>) | undefined;
  /** The main session's child conversations, one launch card per delegating turn. */
  subagents?: readonly ChatSubagentDescriptor[] | undefined;
  onOpenSubagent?: OpenSubagentById | undefined;
  /** A search or delivery jump. A new nonce can revisit the same item. */
  reveal?:
    | {
        readonly itemId: string;
        readonly query?: string | undefined;
        readonly nonce: number;
        readonly focus?: boolean | undefined;
      }
    | undefined;
  /** Forks through a completed answer. */
  onForkMessage?: ((item: ChatAssistantMessage) => Promise<void>) | undefined;
  /** Opens the rewind confirmation for this user message. */
  onRewindMessage?: ((item: ChatUserMessage) => void) | undefined;
  /**
   * The thread's present and next turns at the end of the feed (T3's timeline footer): the queued
   * messages sit above the composer without taking a row of their own.
   */
  footer?: ReactNode | null | undefined;
}

export interface ChatTimelineLocalRow {
  key: string;
  content: ReactNode;
}

type TimelineRow = ChatRow | ({ kind: "local" } & ChatTimelineLocalRow);

const NO_SUBAGENTS: readonly ChatSubagentDescriptor[] = [];

/** The way back to the newest row, for the control above the composer. */
export interface ChatTimelineScroll {
  /**
   * Returns the view to the newest row and re-arms the follow. Returns the transcript's focusable
   * root: a keyboard press unmounts the control under the user, and the keys belong to the
   * transcript next, not to the body.
   */
  scrollToEnd: () => HTMLElement | null;
}

function atEnd(node: HTMLElement): boolean {
  return node.scrollTop + node.clientHeight >= node.scrollHeight - 2;
}

/** Distance from the top edge at which backward pagination fetches the next older page. */
const LOAD_OLDER_THRESHOLD_PX = 160;

/** Whether a row, or anything inside a turn's fold, holds this item. */
function rowHasItem(row: TimelineRow, itemId: string): boolean {
  if (row.kind === "local") return false;
  switch (row.kind) {
    case "item":
      return row.item.id === itemId;
    case "tool":
      return row.call.id === itemId;
    case "turn":
      return row.rows.some((inner) => rowHasItem(inner, itemId));
    case "working":
    case "starting":
    case "subagent-group":
      return false;
  }
  return false;
}

/**
 * The virtualized timeline (`@legendapp/list`): only the rows in and around the viewport are in
 * the DOM, and a streamed delta re-renders the list without mounting the transcript. It follows
 * the end while the user is at the end and releases the follow as soon as the user scrolls up;
 * while it is released, one control above the composer returns the view to the end and counts the
 * rows that arrived since (T3's `ScrollToEndButton` in `TimelineOverlays.tsx`).
 *
 * A mount is not a fresh session: the row the user was reading and the open folds come from the
 * workspace's memory for this session, so closing the tab and coming back lands where they were.
 */
export function ChatTimeline({
  items,
  localRows,
  turn,
  turnStartedAt,
  turnEndedAt,
  startupPhase = null,
  dispatching = false,
  agent,
  providerName,
  waiting,
  onScrollbarWidth,
  memory,
  expanded,
  onToggleFold,
  onAway,
  scrollToEnd,
  alignEnd = true,
  hasOlder = false,
  loadingOlder = false,
  olderFailure = null,
  onLoadOlder,
  onRetrySwitch,
  subagents = NO_SUBAGENTS,
  onOpenSubagent,
  reveal,
  onForkMessage,
  onRewindMessage,
  footer,
}: ChatTimelineProps) {
  const rows = useMemo((): TimelineRow[] => {
    const merged: TimelineRow[] = [
      ...chatRows({
        items,
        turn,
        turnStartedAt,
        turnEndedAt,
        startupPhase,
        dispatching,
        subagents,
      }),
      ...(localRows ?? []).map((row): TimelineRow => ({ kind: "local", ...row })),
    ];
    // The footer is the feed's end, after every row and card: the present and the queued turns.
    if (footer !== undefined && footer !== null) {
      merged.push({ kind: "local", key: "timeline-footer", content: footer });
    }
    return merged;
  }, [
    items,
    localRows,
    turn,
    turnStartedAt,
    turnEndedAt,
    startupPhase,
    dispatching,
    subagents,
    footer,
  ]);
  // The actions row belongs to each turn's answer; the projection's rows put it under the last
  // assistant message the same way (`hiddenKeys`).
  const actionsFor = useMemo(() => terminalAssistantIds(items), [items]);
  const list = useRef<LegendListRef>(null);
  /** What this session was left with; read once, because a later mount is not a restore. */
  const [restored] = useState(() => memory.read());
  const restoredAtEnd = restored.anchor === undefined || restored.atEnd;
  /** False after the user moved up, so a layout change below does not drag the view back. */
  const [follow, setFollow] = useState(restoredAtEnd);
  /** The same latch the effects below read; a programmatic move can clear it before a render. */
  const followRef = useRef(follow);
  useEffect(() => {
    followRef.current = follow;
  }, [follow]);
  /** A disclosure in flight moves the view on purpose; growth must not drag it back. */
  const disclosureRef = useRef(false);
  /** Anchor captured right before prepending older history so the viewport stays put. */
  const prependAnchorRef = useRef<{
    firstKey: string;
    scrollHeight: number;
    scrollTop: number;
  } | null>(null);
  // The tail id survives both token replacements and older pages inserted before it.
  const tail = items.at(-1)?.id;
  const [leftAt, setLeftAt] = useState(restoredAtEnd ? undefined : tail);
  const followConfig = useMemo(() => ({ on: { dataAppend: true, dataChange: true } }), []);

  const scrollNode = useCallback((): HTMLElement | null => {
    const node = list.current?.getScrollableNode();
    return node instanceof HTMLElement ? node : null;
  }, []);

  // The dock's side inset depends on the scrollbar the scroller took; report it before the first
  // paint so the composer and the rows do not start a few pixels apart and settle later.
  useLayoutEffect(() => {
    const node = scrollNode();
    if (node !== null) onScrollbarWidth?.(node.offsetWidth - node.clientWidth);
  }, [onScrollbarWidth, scrollNode]);

  const lastItem = useRef(tail);
  useLayoutEffect(() => {
    lastItem.current = tail;
  }, [tail]);
  const setFollowing = useCallback((following: boolean) => {
    followRef.current = following;
    setFollow(following);
    setLeftAt((current) => (following ? undefined : (current ?? lastItem.current)));
  }, []);

  const triggerLoadOlder = useCallback(() => {
    if (loadingOlder || onLoadOlder === undefined) return;
    const node = scrollNode();
    const firstKey = rows[0]?.key;
    if (node !== null && firstKey !== undefined) {
      prependAnchorRef.current = {
        firstKey,
        scrollHeight: node.scrollHeight,
        scrollTop: node.scrollTop,
      };
    }
    void onLoadOlder();
  }, [loadingOlder, onLoadOlder, rows, scrollNode]);

  /**
   * The latch follows the list's own at-end state on every scroll, whatever moved it: a wheel, a
   * scrollbar or a key. That makes it reversible — a wheel back to the bottom re-arms it even after
   * a keyboard PageUp released it — instead of only the key handler writing the flag. The row
   * under the top edge goes to this session's memory, which is what a later mount restores.
   */
  const syncFollow = useCallback(() => {
    const node = scrollNode();
    const state = list.current?.getState();
    // The DOM is the authority on whether the end is visible: the list's own flag can lag a
    // viewport resize by a frame and would release the follow when the composer shrinks.
    const following = node === null ? (state?.isAtEnd ?? false) : atEnd(node);
    followRef.current = following;
    setFollowing(following);
    // The row under the top edge is the one a remount has to put back there; the list's own
    // anchor reports the row above it, which lands a turn early.
    if (node === null) return;
    const box = node.getBoundingClientRect();
    const reading = [...node.querySelectorAll<HTMLElement>("[data-row-key]")].find(
      (row) => row.getBoundingClientRect().bottom > box.top + 1,
    );
    const key = reading?.dataset["rowKey"];
    if (key !== undefined && reading !== undefined) {
      const offsetWithinRow = Math.max(
        0,
        Math.round(box.top - reading.getBoundingClientRect().top),
      );
      memory.remember(
        { key, index: rows.findIndex((row) => row.key === key), offsetWithinRow },
        following,
      );
    }
    if (
      hasOlder &&
      !loadingOlder &&
      olderFailure === null &&
      onLoadOlder !== undefined &&
      !following &&
      node.scrollHeight > node.clientHeight &&
      node.scrollTop <= LOAD_OLDER_THRESHOLD_PX
    ) {
      triggerLoadOlder();
    }
  }, [
    hasOlder,
    loadingOlder,
    memory,
    olderFailure,
    onLoadOlder,
    rows,
    scrollNode,
    setFollowing,
    triggerLoadOlder,
  ]);

  // Preserve the visual scroll anchor when older pages are prepended above the viewport.
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    if (anchor === null) return;
    if (rows.length === 0 || rows[0]?.key === anchor.firstKey) return;
    const anchorIndex = rows.findIndex((row) => row.key === anchor.firstKey);
    if (anchorIndex <= 0) {
      prependAnchorRef.current = null;
      return;
    }
    prependAnchorRef.current = null;
    const adjust = () => {
      const node = scrollNode();
      if (node === null) return;
      const delta = node.scrollHeight - anchor.scrollHeight;
      if (delta > 0) {
        node.scrollTop = anchor.scrollTop + delta;
      }
    };
    adjust();
    const frame = requestAnimationFrame(adjust);
    return () => cancelAnimationFrame(frame);
  }, [items.length, rows, scrollNode]);

  const leftIndex = follow ? -1 : items.findLastIndex((item) => item.id === leftAt);
  const away = follow ? null : leftIndex < 0 ? 0 : items.length - leftIndex - 1;
  useEffect(() => {
    onAway(away);
  }, [away, onAway]);

  /**
   * The list follows appends, but content can grow inside a row — an open live fold taking a new
   * call, a notice after the answer, a diff finishing its render — and that changes no top-level
   * key. The list's own content box is sized to the whole transcript, so its resize is the moment
   * the new height exists; the tail is pinned then. A user who scrolled up has already cleared
   * the latch, and a disclosure in flight owns the view until its two frames are done.
   *
   * The scroller itself resizes when the composer's dock grows or the window changes. Pin then
   * only if the end was in view before the resize: a shrinking viewport must not leave the last
   * rows below the fold, and a reader who was away keeps their place.
   */
  useEffect(() => {
    const node = scrollNode();
    const content = node?.firstElementChild;
    if (node === null || !(content instanceof HTMLElement)) return undefined;
    let frame = 0;
    let viewportHeight = node.clientHeight;
    const reportScrollbar = () => onScrollbarWidth?.(node.offsetWidth - node.clientWidth);
    const pin = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const current = scrollNode();
        if (!followRef.current || current === null || atEnd(current)) return;
        void list.current?.scrollToEnd({ animated: false }).then(() => {
          const scroller = scrollNode();
          // The list's own metrics can lag the dock's resize by a frame; clamp to the DOM's end so
          // the last row does not stay below the fold after the scroll command.
          if (scroller !== null && !atEnd(scroller)) scroller.scrollTop = scroller.scrollHeight;
          // A scroll event from the resize may have released the latch before this landed; the
          // view is at the end now, so take it back rather than leaving a stale control behind.
          followRef.current = true;
          setFollowing(true);
        });
      });
    };
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === node) {
          reportScrollbar();
          const wasAtEnd = node.scrollTop + viewportHeight >= node.scrollHeight - 2;
          viewportHeight = node.clientHeight;
          if (disclosureRef.current) continue;
          if (!wasAtEnd) {
            // A taller viewport can bring the end back into view without firing a scroll event.
            if (!followRef.current && atEnd(node)) setFollowing(true);
            continue;
          }
          followRef.current = true;
          setFollowing(true);
          pin();
        } else if (entry.target === content) {
          if (disclosureRef.current) continue;
          if (!followRef.current) {
            // Shrinking content (such as a turn folding or estimated row sizes settling) can leave
            // the whole transcript in view without a scroll event; re-arm so the away pill clears.
            if (atEnd(node)) setFollowing(true);
            continue;
          }
          pin();
        }
      }
    });
    observer.observe(content);
    observer.observe(node);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [scrollNode, setFollowing, onScrollbarWidth]);

  /**
   * Opens or closes a fold without letting the list drag the view to it. A list that is following
   * its end ignores a held anchor ("returns the anchor without interrupting end following"), so
   * that follow is released before the layout changes; two frames later the latch is taken from
   * where the layout actually left the view, which keeps the end following after a disclosure that
   * closed and releases it after one that grew the content under the user. T3 suspends its
   * end-scroll maintenance for a disclosure for the same reason (`MessagesTimeline.tsx`).
   */
  const toggleFold = useCallback(
    (key: string) => {
      if (list.current?.getState().isFollowingEnd === true) list.current.cancelScroll();
      disclosureRef.current = true;
      onToggleFold(key);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const node = scrollNode();
          if (node !== null) {
            const end = atEnd(node);
            followRef.current = end;
            setFollowing(end);
          }
          disclosureRef.current = false;
        });
      });
    },
    [onToggleFold, scrollNode, setFollowing],
  );

  /** Keyboard scrolling: a move up releases the end follow, reaching the end takes it again. */
  const scrollBy = async (delta: number) => {
    const node = scrollNode();
    if (node === null) return;
    const before = node.scrollTop;
    const max = Math.max(0, node.scrollHeight - node.clientHeight);
    const target = Math.max(0, Math.min(max, before + delta));
    await list.current?.scrollToOffset({ offset: target, animated: false });
    const after = node.scrollTop;
    if (after < before - 1) {
      followRef.current = false;
      setFollowing(false);
    } else if (atEnd(node)) {
      followRef.current = true;
      setFollowing(true);
    }
  };

  /**
   * The pointer's way back to the end, called by the control above the composer. End does the
   * same from the keyboard. The focusable root comes back with it because a keyboard press
   * unmounts the control under the user: the transcript, not the body, owns the keys next.
   */
  useImperativeHandle(
    scrollToEnd,
    () => ({
      scrollToEnd: () => {
        void list.current?.scrollToEnd({ animated: !prefersReducedMotion() }).then(() => {
          followRef.current = true;
          setFollowing(true);
        });
        const node = scrollNode();
        return node?.closest<HTMLElement>('[role="log"]') ?? node;
      },
    }),
    [scrollNode, setFollowing],
  );

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    // Rows carry their own buttons; arrows in a row must not scroll the transcript.
    if (event.target !== event.currentTarget) return;
    const node = scrollNode();
    if (node === null) return;
    switch (event.key) {
      case "PageUp":
        event.preventDefault();
        void scrollBy(-node.clientHeight * 0.9);
        return;
      case "PageDown":
        event.preventDefault();
        void scrollBy(node.clientHeight * 0.9);
        return;
      case "ArrowUp":
        event.preventDefault();
        void scrollBy(-48);
        return;
      case "ArrowDown":
        event.preventDefault();
        void scrollBy(48);
        return;
      case "Home":
        event.preventDefault();
        followRef.current = false;
        setFollowing(false);
        void list.current?.scrollToOffset({ offset: 0, animated: false }).then(() => {
          if (!atEnd(node)) return;
          followRef.current = true;
          setFollowing(true);
        });
        return;
      case "End":
        event.preventDefault();
        void list.current?.scrollToEnd({ animated: false }).then(() => {
          followRef.current = true;
          setFollowing(true);
        });
        return;
      default:
        return;
    }
  };

  // A reveal is a one-shot command. Appends must not pull the reader back to a previous hit.
  const jumped = useRef<typeof reveal>(undefined);
  useLayoutEffect(() => {
    if (!reveal || jumped.current === reveal) return;
    const index = rows.findIndex((row) => rowHasItem(row, reveal.itemId));
    const row = rows[index];
    const target = list.current;
    if (!target) return;
    if (!row) {
      // A delivery jump can name a queue row the transcript never carries, or one that is no
      // longer there. Releasing the follow for a row that does not exist would strand the view
      // at the end with the return control showing.
      jumped.current = reveal;
      return;
    }
    target.cancelScroll();
    followRef.current = false;
    // oxlint-disable-next-line react/set-state-in-effect -- a reveal is an imperative scroll command, and the latch follows where it lands.
    setFollowing(false);
    const inner =
      row.kind === "turn" ? row.rows.find((child) => rowHasItem(child, reveal.itemId)) : row;
    const keys = [];
    if (row.kind === "turn" && inner && row.hidden.has(inner.key)) keys.push(row.key);
    if (
      inner?.kind === "tool" ||
      (inner?.kind === "item" &&
        ["reasoning", "tool-call", "user-request"].includes(inner.item.kind))
    )
      keys.push(inner.key);
    const closed = keys.filter((key) => !expanded.has(key));
    if (closed.length) {
      for (const key of closed) if (!memory.read().expanded.has(key)) onToggleFold(key);
      return;
    }
    jumped.current = reveal;
    void target.scrollToIndex({ index, animated: false, viewPosition: 0.25 });
  }, [reveal, rows, expanded, memory, onToggleFold, setFollowing]);
  useEffect(() => {
    const node = scrollNode();
    if (!node || !reveal) return undefined;
    return markSearch(node, reveal);
  }, [reveal, scrollNode]);

  const openable = useMemo(() => new Set(subagents.map((agent) => agent.id)), [subagents]);
  const renderItem = useCallback(
    ({ item }: { item: TimelineRow }) => (
      // The list spans the pane for its scrollbar, so each row carries the session lane itself.
      <ContentLane className="mx-auto">
        {/* The row's identity in the DOM: a restore and a test can both name the row they mean. */}
        <div
          data-row-key={item.key}
          data-item-id={item.kind === "item" || item.kind === "tool" ? item.key : undefined}
          tabIndex={-1}
          className="focus-visible:outline focus-visible:outline-ring"
        >
          {item.kind === "local" ? (
            item.content
          ) : (
            <TranscriptRow
              row={item}
              expanded={expanded}
              onToggleFold={toggleFold}
              waiting={waiting}
              actionsFor={actionsFor}
              onRetrySwitch={onRetrySwitch}
              onForkMessage={onForkMessage}
              onRewindMessage={onRewindMessage}
              agent={agent}
              providerName={providerName}
              onOpenSubagent={
                item.kind === "item" &&
                item.item.kind === "subagent-result" &&
                !openable.has(item.item.subagentId)
                  ? undefined
                  : onOpenSubagent
              }
            />
          )}
        </div>
      </ContentLane>
    ),
    [
      expanded,
      toggleFold,
      waiting,
      actionsFor,
      onRetrySwitch,
      onForkMessage,
      onRewindMessage,
      onOpenSubagent,
      openable,
      agent,
      providerName,
    ],
  );

  const olderHistoryHeader = useMemo(() => {
    if (!hasOlder && olderFailure === null) return null;
    const problem =
      olderFailure === null
        ? null
        : describeChatError(olderFailure.message, { operation: "load older messages" });
    const retryable =
      olderFailure !== null &&
      olderFailure.code !== "FORBIDDEN" &&
      olderFailure.code !== "UNAUTHORIZED" &&
      onLoadOlder !== undefined;
    return (
      <ContentLane className="mx-auto">
        <div className="flex flex-col gap-1.5 py-2">
          {hasOlder && (
            <div className="flex items-center gap-3 text-center text-xs text-muted-foreground">
              <span className="h-px min-w-4 flex-1 bg-foreground/15" />
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={loadingOlder || onLoadOlder === undefined}
                aria-label="Load earlier turns"
                onClick={triggerLoadOlder}
              >
                {loadingOlder ? "Loading earlier turns…" : "Load earlier turns"}
              </Button>
              <span className="h-px min-w-4 flex-1 bg-foreground/15" />
            </div>
          )}
          {problem !== null && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-center gap-2 text-center text-xs text-destructive"
            >
              <span className="break-words whitespace-pre-wrap">{problem.description}</span>
              {retryable && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={loadingOlder}
                  onClick={triggerLoadOlder}
                >
                  Retry
                </Button>
              )}
            </div>
          )}
        </div>
      </ContentLane>
    );
  }, [hasOlder, loadingOlder, olderFailure, onLoadOlder, triggerLoadOlder]);

  /**
   * A session that was scrolled before opens on the row it was reading, and one that was at the
   * end opens at the end. A remembered row that no longer exists — the fold that held it is
   * closed again — falls back to the row at the same index, then to the end.
   */
  const remembered = restored.anchor;
  const anchorIndex =
    remembered === undefined ? -1 : rows.findIndex((row) => row.key === remembered.key);
  const startIndex =
    remembered === undefined
      ? -1
      : anchorIndex >= 0
        ? anchorIndex
        : Math.min(remembered.index, rows.length - 1);
  const restoredOffset =
    anchorIndex >= 0 &&
    remembered?.offsetWithinRow !== undefined &&
    Number.isFinite(remembered.offsetWithinRow) &&
    remembered.offsetWithinRow > 0
      ? remembered.offsetWithinRow
      : 0;
  return (
    <LegendList
      ref={list}
      data={rows}
      keyExtractor={(row: TimelineRow) => row.key}
      // Folds and highlights change outside the list's row data.
      extraData={expanded}
      ListHeaderComponent={olderHistoryHeader}
      renderItem={renderItem}
      estimatedItemSize={96}
      estimatedListSize={{ width: 720, height: 480 }}
      {...(remembered === undefined || restored.atEnd || startIndex < 0
        ? { initialScrollAtEnd: true }
        : {
            initialScrollIndex: {
              index: startIndex,
              ...(restoredOffset > 0 ? { viewOffset: -restoredOffset } : {}),
            },
          })}
      alignItemsAtEnd={alignEnd}
      maintainScrollAtEnd={follow ? followConfig : false}
      recycleItems={false}
      className="chat-timeline h-full overflow-anchor-none focus-visible:outline-none"
      data-testid="chat-timeline"
      tabIndex={0}
      role="log"
      aria-label="Chat transcript"
      onScroll={syncFollow}
      onUserScroll={syncFollow}
      onKeyDown={onKeyDown}
      contentContainerStyle={{
        paddingTop: 8,
        paddingBottom: 8,
        // The gutter the scrollbar will take is inside the scroller, so the bar stays at the pane's
        // edge. The side inset is the composer dock's `px-4`, in rem, so both lanes scale together.
        paddingLeft: "1rem",
        paddingRight: "1rem",
      }}
    />
  );
}
