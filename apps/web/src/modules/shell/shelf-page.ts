import { useCallback, useMemo, useState } from "react";
import { type VisualTaskRow } from "../../common/ui/index.ts";

/** Rows an open shelf mounts at first, and the step each Show more adds. */
const SHELF_INITIAL_COUNT = 10;
export const SHELF_PAGE_COUNT = 25;

/**
 * One shelf's paging: the open shelf mounts one page and grows only on request, while a collapsed
 * shelf mounts the current row alone. Both shelves share this rule, so a hidden row behaves alike.
 */
export function useShelfPage(
  rows: readonly VisualTaskRow[],
  expanded: boolean,
  currentId: string | undefined,
) {
  const [visibleCount, setVisibleCount] = useState(SHELF_INITIAL_COUNT);
  const page = useMemo(() => rows.slice(0, visibleCount), [rows, visibleCount]);
  const current = rows.find((row) => row.id === currentId);
  const shown = useMemo(() => {
    if (!expanded) return current === undefined ? [] : [current];
    // A route can name a row below the mounted page: mount it on its own, as the closed shelf
    // mounts its current row, rather than mounting every older row above it.
    if (current === undefined || page.includes(current)) return page;
    return [...page, current];
  }, [current, expanded, page]);
  const hiddenCount = Math.max(0, rows.length - visibleCount);
  const reveal = useCallback(() => {
    const next = rows[visibleCount]?.id;
    setVisibleCount((count) => count + SHELF_PAGE_COUNT);
    return next;
  }, [rows, visibleCount]);
  return { shown, hiddenCount, showMore: expanded && hiddenCount > 0, reveal };
}
