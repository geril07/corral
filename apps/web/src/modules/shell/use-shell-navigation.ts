import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { requestAreaFocus, startShellFocus } from "../../common/focus/index.ts";
import { type VisualDraftRow, type VisualTaskRow } from "../../common/ui/index.ts";
import { isDesktopHost } from "../connection/index.ts";
import { useVisualSidebarPane } from "./sidebar-pane.ts";
import { useSettledShelf, useSnoozedShelf } from "./shelves.ts";
import type { VisualShellViewProps, SnoozeOutcome } from "./shell-types.ts";
import { useShelfPage } from "./shelf-page.ts";

/** Each shelf's disclosure and Show more row are one keyboard stop; ids are UUIDs, so none clash. */
export const SNOOZE_SHELF_STOP = "snooze-shelf";
export const SNOOZE_SHELF_MORE_STOP = "snooze-shelf-more";
export const SETTLED_SHELF_STOP = "settled-shelf";
export const SETTLED_SHELF_MORE_STOP = "settled-shelf-more";

/** Where a row can live in the sidebar: the active list, or one of the two shelves. */
type RowHome = "active" | "snoozed" | "settled";

/** No rows, as one stable value: an inline `[]` default would change on every render. */
const NO_ROWS: readonly VisualTaskRow[] = [];
/** No drafts, for a host with no device-local store. */
const NO_DRAFTS: readonly VisualDraftRow[] = [];

export function useShellNavigation({
  rows,
  drafts = NO_DRAFTS,
  settledRows: settled = NO_ROWS,
  snoozedRows = NO_ROWS,
  selectedId,
  onSelectTask: selectTask,
  onSelectDraft,
  composerOpen = false,
  taskActions,
  rowFocus,
}: VisualShellViewProps) {
  const pane = useVisualSidebarPane();
  const shelf = useSettledShelf();
  const snoozedShelf = useSnoozedShelf();
  // The selection may name a snoozed or settled task: both shelves are part of the one list, so a
  // hidden row is found before the fallback to the first active one.
  const selected =
    selectedId === null
      ? undefined
      : ([...rows, ...snoozedRows, ...settled].find((row) => row.id === selectedId) ?? rows[0]);
  const shellRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  // One controller owns F6, the area chords, last-focused memory and focus-loss recovery.
  useEffect(() => startShellFocus({ desktop: isDesktopHost() }), []);
  const newTaskButton = useRef<HTMLButtonElement>(null);
  const sidebarFrame = useRef<HTMLElement>(null);
  const shelfToggle = useRef<HTMLButtonElement>(null);
  const settledMore = useRef<HTMLButtonElement>(null);
  const snoozedShelfToggle = useRef<HTMLButtonElement>(null);
  const snoozedMore = useRef<HTMLButtonElement>(null);
  // The row a page reveals, so the keyboard lands in the list when Show more unmounts instead.
  const pendingSettledRow = useRef<string | undefined>(undefined);
  const pendingSnoozedRow = useRef<string | undefined>(undefined);
  const toggleLayer = useRef<HTMLDivElement>(null);
  const toggleButton = useRef<HTMLButtonElement>(null);
  const openToggleSlot = useRef<HTMLSpanElement>(null);
  const closedToggleSlot = useRef<HTMLSpanElement>(null);
  const pendingFocus = useRef<number | null>(null);
  /** Where a moved row came from, until the row lands in its new list or the user moves on. */
  const moveFocus = useRef<{ id: string; from: RowHome } | undefined>(undefined);
  /**
   * The row on screen when it was snoozed, until the watch removes it. A selection it would make
   * must not overwrite a choice the user made while the write was in flight.
   */
  const parkFocus = useRef<{ id: string; index: number } | undefined>(undefined);
  // One transient-state clear for both: a moved row's focus intent and a parked selection end
  // on the user's next input, so neither can act after the user has moved on.
  const clearTransient = useCallback(() => {
    moveFocus.current = undefined;
    parkFocus.current = undefined;
  }, []);
  const { hidden, toggle } = pane;

  // The sidebar frame, not the scroller: a settled row lives in the shelf below the active list.
  const rowElement = useCallback(
    (id: string) =>
      sidebarFrame.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(id)}"]`) ??
      null,
    [],
  );
  const draftElement = useCallback(
    (id: string) =>
      sidebarFrame.current?.querySelector<HTMLElement>(`[data-draft-id="${CSS.escape(id)}"]`) ??
      null,
    [],
  );
  const focusRow = useCallback(
    (id: string) => {
      requestAnimationFrame(() => rowElement(id)?.focus());
    },
    [rowElement],
  );
  const selectRow = useCallback(
    (id: string) => {
      selectTask(id);
      focusRow(id);
    },
    [focusRow, selectTask],
  );
  // Opening a draft hands the keyboard to its composer, whether the row was clicked or the
  // keyboard walked to it from a task row.
  const selectDraftRow = useCallback(
    (id: string) => {
      onSelectDraft?.(id);
    },
    [onSelectDraft],
  );
  // The composer is a view, not a selected row: its open state also silences row chords.
  const currentTaskId = composerOpen ? undefined : selected?.id;
  const taskOrder = useMemo(
    () => [...rows, ...snoozedRows, ...settled].map((row) => row.id),
    [rows, snoozedRows, settled],
  );
  // What each shelf mounts: one page while open, the current row alone while closed.
  const {
    shown: shownSnoozed,
    hiddenCount: hiddenSnoozed,
    showMore: moreSnoozed,
    reveal: revealSnoozed,
  } = useShelfPage(snoozedRows, snoozedShelf.expanded, currentTaskId);
  const {
    shown: shownSettled,
    hiddenCount: hiddenSettled,
    showMore: moreSettled,
    reveal: revealSettled,
  } = useShelfPage(settled, shelf.expanded, currentTaskId);
  // Navigation and a moved row's intent read the rows as they are *now*, through refs, so their
  // callbacks stay one identity across a status tick instead of re-rendering every mounted card.
  const rowsRef = useRef(rows);
  const draftsRef = useRef(drafts);
  const snoozedRef = useRef(snoozedRows);
  const settledRef = useRef(settled);
  const shownSnoozedRef = useRef(shownSnoozed);
  const shownSettledRef = useRef(shownSettled);
  const moreSnoozedVisibleRef = useRef(moreSnoozed);
  const moreSettledVisibleRef = useRef(moreSettled);
  useLayoutEffect(() => {
    rowsRef.current = rows;
    draftsRef.current = drafts;
    snoozedRef.current = snoozedRows;
    settledRef.current = settled;
    shownSnoozedRef.current = shownSnoozed;
    shownSettledRef.current = shownSettled;
    moreSnoozedVisibleRef.current = moreSnoozed;
    moreSettledVisibleRef.current = moreSettled;
  }, [drafts, rows, snoozedRows, settled, shownSnoozed, shownSettled, moreSnoozed, moreSettled]);
  // Every keyboard stop in the sidebar's order: the drafts, then the active cards, then each
  // shelf's toggle, the rows it mounts and its Show more.
  const navigate = useCallback(
    (from: string, direction: -1 | 1) => {
      const stops = [
        ...draftsRef.current.map((draft) => draft.id),
        ...rowsRef.current.map((row) => row.id),
      ];
      if (snoozedRef.current.length > 0) {
        stops.push(SNOOZE_SHELF_STOP);
        for (const row of shownSnoozedRef.current) stops.push(row.id);
        if (moreSnoozedVisibleRef.current) stops.push(SNOOZE_SHELF_MORE_STOP);
      }
      if (settledRef.current.length > 0) {
        stops.push(SETTLED_SHELF_STOP);
        for (const row of shownSettledRef.current) stops.push(row.id);
        if (moreSettledVisibleRef.current) stops.push(SETTLED_SHELF_MORE_STOP);
      }
      const index = stops.indexOf(from);
      if (index === -1) return;
      const next = stops[Math.min(stops.length - 1, Math.max(0, index + direction))];
      if (next === undefined || next === from) return;
      if (draftsRef.current.some((draft) => draft.id === next)) {
        selectDraftRow(next);
        return;
      }
      switch (next) {
        case SNOOZE_SHELF_STOP:
          snoozedShelfToggle.current?.focus();
          return;
        case SNOOZE_SHELF_MORE_STOP:
          snoozedMore.current?.focus();
          return;
        case SETTLED_SHELF_STOP:
          shelfToggle.current?.focus();
          return;
        case SETTLED_SHELF_MORE_STOP:
          settledMore.current?.focus();
          return;
        default:
          selectRow(next);
      }
    },
    [selectDraftRow, selectRow],
  );
  const showMoreSnoozed = useCallback(() => {
    pendingSnoozedRow.current = revealSnoozed();
  }, [revealSnoozed]);
  const showMoreSettled = useCallback(() => {
    pendingSettledRow.current = revealSettled();
  }, [revealSettled]);
  // Show more stays mounted while rows remain, so it keeps the keyboard; the appended page is
  // scrolled into view. Only the last page unmounts it, and then the keyboard lands on that row.
  useLayoutEffect(() => {
    const pending = pendingSnoozedRow.current;
    if (pending === undefined) return;
    // The new page is mounted by this render; an id that is gone means the list moved on.
    if (!shownSnoozed.some((row) => row.id === pending)) {
      pendingSnoozedRow.current = undefined;
      return;
    }
    pendingSnoozedRow.current = undefined;
    if (moreSnoozed) {
      rowElement(pending)?.scrollIntoView({ block: "nearest" });
      return;
    }
    rowElement(pending)?.focus();
  }, [moreSnoozed, rowElement, shownSnoozed]);
  useLayoutEffect(() => {
    const pending = pendingSettledRow.current;
    if (pending === undefined) return;
    if (!shownSettled.some((row) => row.id === pending)) {
      pendingSettledRow.current = undefined;
      return;
    }
    pendingSettledRow.current = undefined;
    if (moreSettled) {
      rowElement(pending)?.scrollIntoView({ block: "nearest" });
      return;
    }
    rowElement(pending)?.focus();
  }, [moreSettled, rowElement, shownSettled]);
  const settle = taskActions?.onToggleSettle;
  // Reads the props, not the refs: a changed list is a changed identity, which is what re-runs the
  // effect that hands the keyboard to the row's new home.
  const homeOf = useCallback(
    (id: string): RowHome | undefined => {
      if (rows.some((row) => row.id === id)) return "active";
      if (snoozedRows.some((row) => row.id === id)) return "snoozed";
      if (settled.some((row) => row.id === id)) return "settled";
      return undefined;
    },
    [rows, snoozedRows, settled],
  );
  // Every row-originated action that moves the row between lists remounts it, so its new home
  // takes the keyboard back. A menu item lives in a portal, so this path cannot ask whether the
  // sidebar held focus; the prefix actions ask that in their own callback.
  const moveRow = useCallback(
    (id: string, run: () => Promise<boolean>) => {
      const from = homeOf(id);
      if (from === undefined) return;
      moveFocus.current = { id, from };
      void run().then(
        (accepted) => {
          // False means the server refused it or nothing moved; either way there is nothing to
          // hand the keyboard back to.
          if (!accepted && moveFocus.current?.id === id) moveFocus.current = undefined;
        },
        () => {
          if (moveFocus.current?.id === id) moveFocus.current = undefined;
        },
      );
    },
    [homeOf],
  );
  const settleRow = useCallback(
    (id: string) => {
      if (settle === undefined) return;
      moveRow(id, () => settle(id));
    },
    [moveRow, settle],
  );
  const snooze = taskActions?.onSnooze;
  /**
   * Snoozing the row on screen leaves nothing to look at, so the row that took its place is
   * selected once the watch lands, or `No task selected.` when it was the last one.
   */
  const snoozeRow = useCallback(
    async (id: string, snoozedUntil: number): Promise<SnoozeOutcome> => {
      if (snooze === undefined) return { accepted: false };
      if (id !== currentTaskId) {
        const from = homeOf(id);
        if (from === undefined) return { accepted: false };
        moveFocus.current = { id, from };
        const outcome = await snooze(id, snoozedUntil);
        if (!outcome.accepted && moveFocus.current?.id === id) moveFocus.current = undefined;
        return outcome;
      }
      parkFocus.current = {
        id,
        index: rowsRef.current.findIndex((row) => row.id === id),
      };
      const outcome = await snooze(id, snoozedUntil);
      if (!outcome.accepted && parkFocus.current?.id === id) parkFocus.current = undefined;
      return outcome;
    },
    [currentTaskId, homeOf, snooze],
  );
  const unsnooze = taskActions?.onUnsnooze;
  const wakeRow = useCallback(
    (id: string) => {
      if (unsnooze === undefined) return;
      moveRow(id, () => unsnooze(id));
    },
    [moveRow, unsnooze],
  );
  const toggleSettle = useCallback(
    (id: string) => {
      if (settle === undefined) return;
      if (sidebarFrame.current?.contains(document.activeElement) === true) {
        settleRow(id);
        return;
      }
      // `prefix d` from the terminal or the main area: the row moves, the keyboard stays put.
      void settle(id);
    },
    [settle, settleRow],
  );
  useLayoutEffect(() => {
    const parked = parkFocus.current;
    if (parked === undefined) return;
    // Wait for the watch: while the row is still active there is nothing to hand the keyboard to.
    if (rows.some((row) => row.id === parked.id)) return;
    parkFocus.current = undefined;
    const next = rows[parked.index] ?? rows[0];
    selectTask(next?.id ?? null);
    if (next === undefined) {
      newTaskButton.current?.focus();
      return;
    }
    requestAnimationFrame(() => rowElement(next.id)?.focus());
  }, [rows, rowElement, selectTask]);
  useLayoutEffect(() => {
    const pending = moveFocus.current;
    if (pending === undefined) return;
    const home = homeOf(pending.id);
    if (home === undefined || home === pending.from) return;
    moveFocus.current = undefined;
    const row = rowElement(pending.id);
    // The row went into a collapsed shelf and is not mounted: its disclosure now names it.
    if (row !== null) row.focus();
    else if (home === "snoozed") snoozedShelfToggle.current?.focus();
    else if (home === "settled") shelfToggle.current?.focus();
  }, [homeOf, rowElement]);
  // A selection that arrives from outside the sidebar (a `?task=` URL on load) is not a focus
  // change, so the shelf has to reveal its current row the way the prior shelf did.
  useLayoutEffect(() => {
    if (currentTaskId === undefined) return;
    rowElement(currentTaskId)?.scrollIntoView({ block: "nearest" });
  }, [currentTaskId, rowElement, shelf.expanded]);
  const focusList = useCallback(() => {
    if (hidden) toggle();
    requestAreaFocus({ area: "sidebar", prefer: "row" });
  }, [hidden, toggle]);
  // One handle for the mounted rows and for the keyboard's landing place when the working area
  // empties; the caller never searches the document.
  const fallbackElement = useCallback(() => {
    const area = mainRef.current;
    const tab =
      area?.querySelector<HTMLElement>('[data-tab-id][aria-selected="true"]') ??
      area?.querySelector<HTMLElement>("[data-tab-id]");
    if (tab !== null && tab !== undefined) return tab;
    // A hidden sidebar is inert, so its buttons cannot take focus.
    if (!hidden) {
      const row = selected === undefined ? null : rowElement(selected.id);
      if (row !== null) return row;
      const first = rows[0];
      const firstRow = first === undefined ? null : rowElement(first.id);
      if (firstRow !== null) return firstRow;
      return newTaskButton.current;
    }
    return toggleButton.current;
  }, [hidden, rowElement, rows, selected]);
  useImperativeHandle(
    rowFocus,
    () => ({ rowElement, draftElement, fallbackElement, snooze: snoozeRow }),
    [draftElement, fallbackElement, rowElement, snoozeRow],
  );

  // One toggle floats over both surfaces; its position is read from the sidebar's real width, so
  // the CSS transition is the only motion and the button follows the same progress every frame.
  const syncToggle = useCallback(() => {
    const shell = shellRef.current;
    const sidebar = sidebarFrame.current;
    const layer = toggleLayer.current;
    const openSlot = openToggleSlot.current;
    const closedSlot = closedToggleSlot.current;
    if (
      shell === null ||
      sidebar === null ||
      layer === null ||
      openSlot === null ||
      closedSlot === null
    ) {
      return;
    }
    const shellBox = shell.getBoundingClientRect();
    const sidebarWidth = sidebar.getBoundingClientRect().width;
    const openBox = openSlot.getBoundingClientRect();
    const closedBox = closedSlot.getBoundingClientRect();
    const progress = pane.width <= 0 ? 1 : Math.min(1, Math.max(0, 1 - sidebarWidth / pane.width));
    const openX = openBox.left - shellBox.left;
    const openY = openBox.top - shellBox.top;
    // The closed slot travels with main; remove the animated sidebar width to get its rest x.
    const closedX = closedBox.left - shellBox.left - sidebarWidth;
    const closedY = closedBox.top - shellBox.top;
    const x = openX + (closedX - openX) * progress;
    const y = openY + (closedY - openY) * progress;
    layer.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }, [pane.width]);

  useLayoutEffect(() => {
    syncToggle();
  });

  useLayoutEffect(() => {
    const sidebar = sidebarFrame.current;
    if (sidebar === null) return undefined;
    const observer = new ResizeObserver(syncToggle);
    observer.observe(sidebar);
    return () => observer.disconnect();
  }, [syncToggle]);

  const toggleSidebar = useCallback(() => {
    const willHide = !hidden;
    const focusWasInside = sidebarFrame.current?.contains(document.activeElement) === true;
    toggle();
    if (!willHide || !focusWasInside) return;
    if (pendingFocus.current !== null) cancelAnimationFrame(pendingFocus.current);
    pendingFocus.current = requestAnimationFrame(() => {
      pendingFocus.current = null;
      toggleButton.current?.focus();
    });
  }, [hidden, toggle]);
  useEffect(
    () => () => {
      if (pendingFocus.current !== null) cancelAnimationFrame(pendingFocus.current);
    },
    [],
  );

  return {
    pane,
    selected,
    shellRef,
    mainRef,
    toggleLayer,
    toggleButton,
    closedToggleSlot,
    clearTransient,
    toggleSidebar,
    focusList,
    taskOrder,
    toggleSettle,
    sidebar: {
      drafts,
      settled,
      snoozedRows,
      shelf,
      snoozedShelf,
      newTaskButton,
      sidebarFrame,
      shelfToggle,
      settledMore,
      snoozedShelfToggle,
      snoozedMore,
      openToggleSlot,
      currentTaskId,
      shownSnoozed,
      hiddenSnoozed,
      moreSnoozed,
      shownSettled,
      hiddenSettled,
      moreSettled,
      navigate,
      showMoreSnoozed,
      showMoreSettled,
      selectRow,
      selectDraftRow,
      settleRow,
      snoozeRow,
      wakeRow,
    },
  };
}
export type ShellNavigation = ReturnType<typeof useShellNavigation>;
