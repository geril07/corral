import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Button } from "./button.tsx";

/** The gap the floating action keeps from the selection and from the window's edges. */
const EDGE = 8;

/** A selection inside `scope` that the floating action currently offers itself for. */
interface SelectionActionState {
  text: string;
  /** The line the selection's moving end is on, in viewport coordinates. */
  rect: DOMRect;
}

/** The line box at the selection's focus, which is where the pointer was released. */
function focusRect(selection: Selection): DOMRect | undefined {
  const node = selection.focusNode;
  if (node === null) return undefined;
  const caret = document.createRange();
  try {
    caret.setStart(node, selection.focusOffset);
  } catch {
    return undefined;
  }
  caret.collapse(true);
  const rects = caret.getClientRects();
  const rect = rects.item(rects.length - 1) ?? caret.getBoundingClientRect();
  return rect.height > 0 ? rect : undefined;
}

/**
 * The floating action a text selection raises (T3's `AssistantSelectionToolbar`, the pill its
 * assistant lane portals over a selection). The kit owns the pill and its placement; the module
 * names the words and says what the selection is for, by marking the containers a selection may be
 * acted on with `data-selection-action`. Only a selection that starts and ends inside one such
 * container, inside `scope`, raises it.
 *
 * The trigger is a real button: Tab reaches it while the selection is up, Escape dismisses it, and
 * pressing it never clears the selection first (`onPointerDown` is cancelled, as in T3).
 */
export function SelectionAction({
  scope,
  label,
  ariaLabel,
  onSelect,
}: {
  /** The element the selection must live in — the transcript, not the whole window. */
  scope: RefObject<HTMLElement | null>;
  /** The pill's visible word. */
  label: string;
  /** The button's accessible name, when the visible word alone is not the action. */
  ariaLabel?: string;
  onSelect: (text: string) => void;
}) {
  const [selection, setSelection] = useState<SelectionActionState>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  /** True while a pointer is still choosing the text, so the pill waits for the release. */
  const dragging = useRef(false);
  /** The frame the release's selection is read on. */
  const releaseFrame = useRef<number | undefined>(undefined);

  useEffect(() => {
    const element = scope.current;
    if (element === null) return undefined;
    const clear = () => setSelection(undefined);
    const update = () => {
      // A drag has not chosen its text yet: the pill appears when the gesture ends, as T3's
      // `observeSelectionActions` does (`lib/selectionActions.ts`).
      if (dragging.current) {
        clear();
        return;
      }
      const selected = window.getSelection();
      if (selected === null || selected.isCollapsed || selected.rangeCount === 0) {
        clear();
        return;
      }
      const range = selected.getRangeAt(0);
      const start = range.startContainer;
      const end = range.endContainer;
      const startElement = start.nodeType === Node.ELEMENT_NODE ? start : start.parentElement;
      const endElement = end.nodeType === Node.ELEMENT_NODE ? end : end.parentElement;
      if (
        !(startElement instanceof Element) ||
        !(endElement instanceof Element) ||
        !element.contains(startElement) ||
        !element.contains(endElement) ||
        startElement.closest("[data-selection-action]") === null ||
        endElement.closest("[data-selection-action]") === null
      ) {
        clear();
        return;
      }
      const text = selected.toString().trim();
      const rects = range.getClientRects();
      // The pill belongs where the gesture ended. Dragging upward or leftward makes the focus the
      // first corner of the range, so the last rect would leave the pill under the old start line.
      const rect =
        focusRect(selected) ?? rects.item(rects.length - 1) ?? range.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      // A selection scrolled out of the lane keeps its text; the action goes with the visible part.
      if (text === "" || rect.bottom < bounds.top || rect.top > bounds.bottom) {
        clear();
        return;
      }
      setSelection({ text, rect });
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!event.isPrimary) return;
      // Pressing the pill is the action, not a new selection gesture (T3 skips its own action
      // targets the same way, `lib/selectionActions.ts`).
      const button = buttonRef.current;
      if (button !== null && event.target instanceof Node && button.contains(event.target)) return;
      dragging.current = event.button === 0;
      if (dragging.current) clear();
    };
    const onPointerUp = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return;
      dragging.current = false;
      // The selection is final on the next frame, after the browser has applied the release.
      if (releaseFrame.current !== undefined) cancelAnimationFrame(releaseFrame.current);
      releaseFrame.current = requestAnimationFrame(() => {
        releaseFrame.current = undefined;
        update();
      });
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    document.addEventListener("selectionchange", update);
    // Scrolling moves the selection's rectangle without a selection change.
    element.addEventListener("scroll", update, true);
    // Tab reaches the pill from the lane, as T3's toolbar does; it stays in the document otherwise.
    const focusOnTab = (event: KeyboardEvent) => {
      const button = buttonRef.current;
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        button === undefined ||
        button === null ||
        button.disabled ||
        (event.target instanceof Node && button.contains(event.target))
      ) {
        return;
      }
      const selected = window.getSelection();
      if (selected === null || selected.rangeCount === 0) return;
      const anchor = selected.getRangeAt(0).commonAncestorContainer;
      const node = anchor.nodeType === Node.ELEMENT_NODE ? anchor : anchor.parentElement;
      if (!(node instanceof Element) || !element.contains(node)) return;
      event.preventDefault();
      button.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", focusOnTab, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      if (releaseFrame.current !== undefined) cancelAnimationFrame(releaseFrame.current);
      document.removeEventListener("selectionchange", update);
      document.removeEventListener("keydown", focusOnTab, true);
      element.removeEventListener("scroll", update, true);
    };
  }, [scope]);

  // Measured after paint so a pill near an edge is pulled inside the window instead of clipped.
  useLayoutEffect(() => {
    const button = buttonRef.current;
    if (button === null || selection === undefined) return;
    const box = button.getBoundingClientRect();
    button.style.left = `${Math.max(EDGE, Math.min(selection.rect.right - box.width, window.innerWidth - box.width - EDGE))}px`;
    // Below the last line, not over the row above it (T3 anchors at `selectionRect.bottom + 4` in
    // `lib/selectionActions.ts`).
    button.style.top = `${Math.max(EDGE, Math.min(selection.rect.bottom + EDGE, window.innerHeight - box.height - EDGE))}px`;
  }, [selection]);

  if (selection === undefined) return null;
  const dismiss = () => {
    window.getSelection()?.removeAllRanges();
    setSelection(undefined);
  };
  return createPortal(
    <Button
      ref={buttonRef}
      type="button"
      variant="floating"
      aria-label={ariaLabel ?? label}
      className="fixed z-50"
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        const text = selection.text;
        dismiss();
        onSelect(text);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      {label}
    </Button>,
    document.body,
  );
}
