import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ReviewCommentDraftCard, SelectionQuoteCommentToolbar } from "./review-comment-inline.tsx";

const VIEWPORT_EDGE = 8;

export interface MarkdownSelectionInfo {
  readonly text: string;
  readonly startLine?: number | undefined;
  readonly endLine?: number | undefined;
}

interface ActiveMarkdownSelection {
  readonly info: MarkdownSelectionInfo;
  readonly rect: DOMRect;
}

function parsePositiveInt(value: string | null): number | undefined {
  if (value === null) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function lineBoundsOf(element: Element): { start: number; end: number } | undefined {
  const start = parsePositiveInt(element.getAttribute("data-source-line-start"));
  if (start === undefined) return undefined;
  const end = parsePositiveInt(element.getAttribute("data-source-line-end")) ?? start;
  return { start, end: Math.max(start, end) };
}

function lastMeaningfulElement(node: Node): Element | null {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? "").trim().length > 0 ? node.parentElement : null;
  }
  if (!(node instanceof Element)) return null;
  for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
    const child = node.childNodes[i];
    if (child === undefined) continue;
    const found = lastMeaningfulElement(child);
    if (found !== null) return found;
  }
  return node.childNodes.length === 0 ? node : null;
}

function previousElementBefore(node: Node, scope: HTMLElement): Element | null {
  let current: Node | null = node;
  while (current !== null && current !== scope) {
    let sibling = current.previousSibling;
    while (sibling !== null) {
      const found = lastMeaningfulElement(sibling);
      if (found !== null) return found;
      sibling = sibling.previousSibling;
    }
    current = current.parentNode;
  }
  return null;
}

function elementAtBoundary(
  container: Node,
  offset: number,
  isEnd: boolean,
  scope: HTMLElement,
): Element | null {
  if (isEnd && offset === 0) {
    const previous = previousElementBefore(container, scope);
    if (previous !== null) return previous;
  }
  if (container instanceof Element) {
    if (container.childNodes.length > 0) {
      const idx = isEnd
        ? Math.max(0, Math.min(offset - 1, container.childNodes.length - 1))
        : Math.max(0, Math.min(offset, container.childNodes.length - 1));
      const child = container.childNodes[idx];
      if (child !== undefined) {
        if (child instanceof Element) {
          return isEnd ? (lastMeaningfulElement(child) ?? child) : child;
        }
        return child.parentElement;
      }
    }
    return container;
  }
  return container.parentElement;
}

function nearestSourceLineElement(el: Element | null, scope: HTMLElement): Element | null {
  if (el === null) return null;
  // Prefer table rows over the enclosing table so cell/row selections stay row-scoped.
  const row = el.closest("tr[data-source-line-start]");
  if (row !== null && scope.contains(row)) return row;
  const block = el.closest("[data-source-line-start]");
  if (block !== null && scope.contains(block)) return block;
  return null;
}

/**
 * Derives 1-based source line coordinates (`startLine..endLine`) for a DOM `Range` inside rendered
 * Markdown stamped with `data-source-line-start` / `data-source-line-end`.
 */
export function resolveMarkdownSelectionLines(
  range: Range,
  scope: HTMLElement,
): { startLine?: number | undefined; endLine?: number | undefined } {
  const startEl = elementAtBoundary(range.startContainer, range.startOffset, false, scope);
  const endEl = elementAtBoundary(range.endContainer, range.endOffset, true, scope);
  const startLineEl = nearestSourceLineElement(startEl, scope);
  const endLineEl = nearestSourceLineElement(endEl, scope);

  if (startLineEl !== null && endLineEl !== null) {
    const startBounds = lineBoundsOf(startLineEl);
    const endBounds = lineBoundsOf(endLineEl);
    if (startBounds !== undefined && endBounds !== undefined) {
      return {
        startLine: Math.min(startBounds.start, endBounds.start),
        endLine: Math.max(startBounds.end, endBounds.end),
      };
    }
  }

  // Fallback for selections spanning container boundaries where start/end elements are wrappers.
  const intersecting = [...scope.querySelectorAll("[data-source-line-start]")].filter((node) => {
    try {
      return range.intersectsNode(node);
    } catch {
      return false;
    }
  });
  if (intersecting.length === 0) return {};

  // Drop ancestor containers (like `table`) when a more specific descendant (like `tr`) also matches.
  const leafNodes = intersecting.filter(
    (candidate) => !intersecting.some((other) => other !== candidate && candidate.contains(other)),
  );
  const targets = leafNodes.length > 0 ? leafNodes : intersecting;
  let minStart: number | undefined;
  let maxEnd: number | undefined;
  for (const target of targets) {
    const bounds = lineBoundsOf(target);
    if (bounds === undefined) continue;
    minStart = minStart === undefined ? bounds.start : Math.min(minStart, bounds.start);
    maxEnd = maxEnd === undefined ? bounds.end : Math.max(maxEnd, bounds.end);
  }
  if (minStart === undefined || maxEnd === undefined) return {};
  return { startLine: minStart, endLine: maxEnd };
}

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
 * Floating `Quote | Comment` selection toolbar and inline Comment popover for rendered Markdown
 * Preview. Does not mutate the rendered DOM with `<mark>` highlights.
 */
export function MarkdownSelectionReview({
  scope,
  scrollContainer,
  enabled,
  onQuote,
  onComment,
}: {
  scope: RefObject<HTMLElement | null>;
  scrollContainer?: RefObject<HTMLElement | null> | undefined;
  enabled: boolean;
  onQuote: (selection: MarkdownSelectionInfo) => boolean | void;
  onComment: (selection: MarkdownSelectionInfo, comment: string) => boolean | void;
}) {
  const [selection, setSelection] = useState<ActiveMarkdownSelection | undefined>();
  const [commentDraft, setCommentDraft] = useState<ActiveMarkdownSelection | undefined>();
  const popoverRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const releaseFrame = useRef<number | undefined>(undefined);

  const clearBrowserSelection = useCallback(() => {
    window.getSelection()?.removeAllRanges();
  }, []);

  useEffect(() => {
    if (!enabled) {
      // oxlint-disable-next-line react/set-state-in-effect -- clear transient selection UI when commenting is disabled.
      setSelection(undefined);
      setCommentDraft(undefined);
      return undefined;
    }
    const element = scope.current;
    if (element === null) return undefined;
    const scroller = scrollContainer?.current ?? element;

    const clear = () => setSelection(undefined);
    const update = () => {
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
        !element.contains(endElement)
      ) {
        clear();
        return;
      }
      const text = selected.toString().trim();
      if (text === "") {
        clear();
        return;
      }
      const rects = range.getClientRects();
      const rect =
        focusRect(selected) ?? rects.item(rects.length - 1) ?? range.getBoundingClientRect();
      const bounds = (scrollContainer?.current ?? element).getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        clear();
        return;
      }
      if (rect.bottom < bounds.top || rect.top > bounds.bottom) {
        clear();
        return;
      }
      const lineSpan = resolveMarkdownSelectionLines(range, element);
      setSelection({
        info: {
          text,
          ...(lineSpan.startLine === undefined ? {} : { startLine: lineSpan.startLine }),
          ...(lineSpan.endLine === undefined ? {} : { endLine: lineSpan.endLine }),
        },
        rect,
      });
    };

    const onPointerDown = (event: PointerEvent) => {
      if (!event.isPrimary) return;
      const target = event.target;
      if (target instanceof Node) {
        if (popoverRef.current?.contains(target)) return;
        const targetEl = target instanceof Element ? target : target.parentElement;
        if (targetEl?.closest("[data-selection-toolbar]") !== null) return;
      }
      dragging.current = event.button === 0;
      if (dragging.current) clear();
    };
    const onPointerUp = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return;
      dragging.current = false;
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
    scroller.addEventListener("scroll", update, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      if (releaseFrame.current !== undefined) cancelAnimationFrame(releaseFrame.current);
      document.removeEventListener("selectionchange", update);
      scroller.removeEventListener("scroll", update, true);
    };
  }, [enabled, scope, scrollContainer]);

  // Dismiss comment popover on outside click.
  useEffect(() => {
    if (commentDraft === undefined) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) return;
      setCommentDraft(undefined);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [commentDraft]);

  useLayoutEffect(() => {
    const node = popoverRef.current;
    if (node === null || commentDraft === undefined) return;
    const box = node.getBoundingClientRect();
    const left = Math.max(
      VIEWPORT_EDGE,
      Math.min(commentDraft.rect.left, window.innerWidth - box.width - VIEWPORT_EDGE),
    );
    const fitsBelow =
      commentDraft.rect.bottom + VIEWPORT_EDGE + box.height <= window.innerHeight - VIEWPORT_EDGE;
    const top = fitsBelow
      ? Math.max(VIEWPORT_EDGE, commentDraft.rect.bottom + VIEWPORT_EDGE)
      : Math.max(VIEWPORT_EDGE, commentDraft.rect.top - box.height - VIEWPORT_EDGE);
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
  }, [commentDraft]);

  if (!enabled) return null;

  if (commentDraft !== undefined) {
    return createPortal(
      <div
        ref={popoverRef}
        role="dialog"
        aria-label="Add review comment"
        className="fixed z-50 w-80 rounded-md border border-border bg-layer-02 p-1 shadow-floating"
      >
        <ReviewCommentDraftCard
          onSubmit={(comment) => {
            const info = commentDraft.info;
            if (onComment(info, comment) === false) return;
            setCommentDraft(undefined);
            setSelection(undefined);
            clearBrowserSelection();
          }}
          onQuote={() => {
            const info = commentDraft.info;
            if (onQuote(info) === false) return;
            setCommentDraft(undefined);
            setSelection(undefined);
            clearBrowserSelection();
          }}
          onCancel={() => {
            setCommentDraft(undefined);
          }}
        />
      </div>,
      document.body,
    );
  }

  if (selection === undefined) return null;

  return (
    <SelectionQuoteCommentToolbar
      rect={selection.rect}
      onQuote={() => {
        const info = selection.info;
        if (onQuote(info) === false) return;
        setSelection(undefined);
        clearBrowserSelection();
      }}
      onComment={() => {
        setCommentDraft(selection);
        setSelection(undefined);
      }}
      onDismiss={() => {
        setSelection(undefined);
        clearBrowserSelection();
      }}
    />
  );
}
