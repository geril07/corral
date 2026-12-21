import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { File } from "@pierre/diffs/react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { useDarkTheme } from "./diff-theme.ts";
import {
  ReviewCommentDraftCard,
  ReviewCommentInlineCard,
  SelectionQuoteCommentToolbar,
} from "./review-comment-inline.tsx";

/** How long an opened line range stays highlighted before the viewer returns to rest. */
const REVEAL_HIGHLIGHT_MS = 2000;

export interface FileRevealTarget {
  line: number;
  endLine?: number | undefined;
  revealId: string | number;
}

export interface FileSourceLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

type FileSourceAnnotation =
  | { readonly kind: "comment"; readonly record: ReviewCommentRecord }
  | { readonly kind: "draft"; readonly startLine: number; readonly endLine: number };

const FILE_SOURCE_STYLE: CSSProperties = {
  minWidth: 0,
  // `@pierre/diffs` reads these on an ancestor; rem keeps the viewer on the interface scale.
  "--diffs-font-size": "0.8125rem",
  "--diffs-line-height": "1.25rem",
} as CSSProperties;

function lineCountOf(text: string): number {
  if (text === "") return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function normalizeSelectedRange(range: SelectedLineRange): { start: number; end: number } {
  const start = Math.min(range.start, range.end);
  const end = Math.max(range.start, range.end);
  return { start, end };
}

function measureLineRect(
  root: HTMLElement | null,
  scrollContainer: RefObject<HTMLElement | null> | undefined,
  lineNumber: number,
): DOMRect | null {
  const host = root?.querySelector("diffs-container");
  const row = host?.shadowRoot?.querySelector<HTMLElement>(`[data-line="${lineNumber}"]`);
  if (row === null || row === undefined) return null;
  const rect = row.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  const scroller = scrollContainer?.current;
  if (scroller != null) {
    const bounds = scroller.getBoundingClientRect();
    if (rect.bottom < bounds.top || rect.top > bounds.bottom) return null;
  }
  return rect;
}

/**
 * Read-only syntax-highlighted source, rendered by `@pierre/diffs`'s `File` view. The module owns
 * the scroll surface and header; this kit primitive owns the renderer, its line numbers/wrapping,
 * transient line reveal, line selection + floating `Quote | Comment` toolbar, gutter `+` utility,
 * and inline review-comment annotations.
 */
export function FileSource({
  path,
  text,
  wrap,
  reveal,
  onRevealed,
  scrollContainer,
  canComment = false,
  comments,
  onQuoteLines,
  onAddComment,
  onEditComment,
  onDeleteComment,
}: {
  path: string;
  text: string;
  /** `wrap` lets long lines wrap; `false` scrolls them horizontally. */
  wrap: boolean;
  reveal?: FileRevealTarget | undefined;
  /** Fires once the requested line has been scrolled into view, so callers can drop the reveal. */
  onRevealed?: ((revealId: string | number) => void) | undefined;
  /** The outer vertical scroller to center the revealed line in. */
  scrollContainer?: RefObject<HTMLElement | null> | undefined;
  /** Enables line selection, gutter `+` utility, and inline Quote/Comment creation. */
  canComment?: boolean | undefined;
  /** Saved review comments for this file; non-empty comments render inline under `endLine`. */
  comments?: readonly ReviewCommentRecord[] | undefined;
  onQuoteLines?: ((range: FileSourceLineRange) => boolean | void) | undefined;
  onAddComment?: ((range: FileSourceLineRange, comment: string) => boolean | void) | undefined;
  onEditComment?: ((id: string, comment: string) => void) | undefined;
  onDeleteComment?: ((id: string) => void) | undefined;
}) {
  const dark = useDarkTheme();
  const rootRef = useRef<HTMLDivElement>(null);
  const lastRevealId = useRef<string | number | undefined>(undefined);
  const highlightTimer = useRef<number | undefined>(undefined);
  const revealFrame = useRef<number | undefined>(undefined);
  const draggingRef = useRef(false);
  const [highlight, setHighlight] = useState<{ start: number; end: number } | null>(null);
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null);
  const [draftRange, setDraftRange] = useState<FileSourceLineRange | null>(null);
  const [toolbarRect, setToolbarRect] = useState<DOMRect | null>(null);
  const file = useMemo(() => ({ name: path, contents: text }), [path, text]);
  const lineCount = useMemo(() => lineCountOf(text), [text]);

  const clearSelection = useCallback(() => {
    setSelection(null);
    setToolbarRect(null);
  }, []);

  const isToolbarIgnoredTarget = useCallback((event: PointerEvent) => {
    const composedPath = event.composedPath();
    if (rootRef.current === null || !composedPath.includes(rootRef.current)) return false;
    for (const node of composedPath) {
      if (!(node instanceof Element)) continue;
      if (node.matches("[data-column-number], [data-utility-button]")) return true;
    }
    return false;
  }, []);

  // Reset transient selection/draft when commenting is turned off.
  useEffect(() => {
    if (!canComment) {
      // oxlint-disable-next-line react/set-state-in-effect -- clear transient selection UI when commenting is disabled.
      setSelection(null);
      setDraftRange(null);
      setToolbarRect(null);
    }
  }, [canComment]);

  // Reset transient selection/draft/highlight when the displayed file path changes.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- clear transient selection UI when switching files.
    setSelection(null);
    setDraftRange(null);
    setToolbarRect(null);
    setHighlight(null);
    window.clearTimeout(highlightTimer.current);
  }, [path]);

  const options = useMemo(
    () => ({
      theme: { light: "pierre-light", dark: "pierre-dark" } as const,
      themeType: dark ? ("dark" as const) : ("light" as const),
      disableFileHeader: true,
      overflow: wrap ? ("wrap" as const) : ("scroll" as const),
      enableLineSelection: canComment,
      enableGutterUtility: canComment,
      onLineSelectionStart: (range: SelectedLineRange | null) => {
        draggingRef.current = true;
        setToolbarRect(null);
        setHighlight(null);
        if (range !== null) {
          setSelection(normalizeSelectedRange(range));
        }
      },
      onLineSelectionChange: (range: SelectedLineRange | null) => {
        if (range === null) {
          setSelection(null);
          setToolbarRect(null);
          return;
        }
        setSelection(normalizeSelectedRange(range));
      },
      onLineSelectionEnd: (range: SelectedLineRange | null) => {
        draggingRef.current = false;
        if (range === null) {
          setSelection(null);
          setToolbarRect(null);
          return;
        }
        const normalized = normalizeSelectedRange(range);
        setHighlight(null);
        setSelection(normalized);
        setToolbarRect(measureLineRect(rootRef.current, scrollContainer, normalized.end));
      },
      onGutterUtilityClick: (range: SelectedLineRange) => {
        draggingRef.current = false;
        const normalized = normalizeSelectedRange(range);
        setHighlight(null);
        setSelection(normalized);
        setToolbarRect(null);
        setDraftRange({ startLine: normalized.start, endLine: normalized.end });
      },
    }),
    [canComment, dark, scrollContainer, wrap],
  );

  // Keep the floating toolbar aligned while scrolling the file surface.
  useEffect(() => {
    const scroller = scrollContainer?.current;
    if (scroller == null || selection === null || draftRange !== null || !canComment) {
      return undefined;
    }
    const updatePosition = () => {
      if (draggingRef.current) return;
      setToolbarRect(measureLineRect(rootRef.current, scrollContainer, selection.end));
    };
    scroller.addEventListener("scroll", updatePosition, { passive: true });
    return () => scroller.removeEventListener("scroll", updatePosition);
  }, [canComment, draftRange, scrollContainer, selection]);

  useEffect(
    () => () => {
      window.clearTimeout(highlightTimer.current);
      if (revealFrame.current !== undefined) cancelAnimationFrame(revealFrame.current);
    },
    [],
  );

  useEffect(() => {
    if (reveal === undefined || reveal.revealId === lastRevealId.current) return;
    lastRevealId.current = reveal.revealId;
    if (lineCount === 0) {
      onRevealed?.(reveal.revealId);
      return;
    }
    const start = Math.min(Math.max(1, Math.floor(reveal.line)), lineCount);
    const end = Math.min(Math.max(start, Math.floor(reveal.endLine ?? start)), lineCount);
    // oxlint-disable-next-line react/set-state-in-effect -- an external reveal command turns into the renderer's transient selection.
    setHighlight({ start, end });
    window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setHighlight(null), REVEAL_HIGHLIGHT_MS);
    if (revealFrame.current !== undefined) cancelAnimationFrame(revealFrame.current);
    let frames = 0;
    const tick = () => {
      const host = rootRef.current?.querySelector("diffs-container");
      const row = host?.shadowRoot?.querySelector<HTMLElement>(`[data-line="${start}"]`);
      if (row !== null && row !== undefined) {
        const scroller = scrollContainer?.current;
        if (scroller != null) {
          const rowRect = row.getBoundingClientRect();
          const box = scroller.getBoundingClientRect();
          const target =
            scroller.scrollTop + rowRect.top - box.top - (box.height - rowRect.height) / 2;
          scroller.scrollTop = Math.max(0, target);
        } else {
          row.scrollIntoView({ block: "center" });
        }
        revealFrame.current = undefined;
        onRevealed?.(reveal.revealId);
        return;
      }
      if (frames < 180) {
        frames += 1;
        revealFrame.current = requestAnimationFrame(tick);
      } else {
        revealFrame.current = undefined;
        onRevealed?.(reveal.revealId);
      }
    };
    revealFrame.current = requestAnimationFrame(tick);
  }, [lineCount, onRevealed, reveal, scrollContainer]);

  const lineAnnotations = useMemo<LineAnnotation<FileSourceAnnotation>[]>(() => {
    const items: LineAnnotation<FileSourceAnnotation>[] = [];
    if (comments !== undefined && lineCount > 0) {
      for (const record of comments) {
        if (record.comment.trim() === "" || record.startLine === undefined) continue;
        const anchorLine = Math.min(Math.max(1, record.endLine ?? record.startLine), lineCount);
        items.push({
          lineNumber: anchorLine,
          metadata: { kind: "comment", record },
        });
      }
    }
    if (draftRange !== null && lineCount > 0) {
      items.push({
        lineNumber: Math.min(Math.max(1, draftRange.endLine), lineCount),
        metadata: { kind: "draft", startLine: draftRange.startLine, endLine: draftRange.endLine },
      });
    }
    return items;
  }, [comments, draftRange, lineCount]);

  const renderAnnotation = useCallback(
    (annotation: LineAnnotation<FileSourceAnnotation>) => {
      const meta = annotation.metadata;
      if (meta.kind === "comment") {
        return (
          <ReviewCommentInlineCard
            key={meta.record.id}
            record={meta.record}
            onEdit={(id, nextComment) => onEditComment?.(id, nextComment)}
            onDelete={(id) => onDeleteComment?.(id)}
          />
        );
      }
      const range: FileSourceLineRange = { startLine: meta.startLine, endLine: meta.endLine };
      return (
        <div key={`draft:${meta.startLine}-${meta.endLine}`} className="my-1.5 mx-3 max-w-2xl">
          <ReviewCommentDraftCard
            onSubmit={(comment) => {
              if (onAddComment?.(range, comment) === false) return;
              setDraftRange(null);
              clearSelection();
            }}
            onQuote={() => {
              if (onQuoteLines?.(range) === false) return;
              setDraftRange(null);
              clearSelection();
            }}
            onCancel={() => {
              setDraftRange(null);
              clearSelection();
            }}
          />
        </div>
      );
    },
    [clearSelection, onAddComment, onDeleteComment, onEditComment, onQuoteLines],
  );

  const selectedLines =
    draftRange !== null
      ? { start: draftRange.startLine, end: draftRange.endLine }
      : selection !== null
        ? selection
        : highlight;

  return (
    <div ref={rootRef} style={FILE_SOURCE_STYLE}>
      <File
        file={file}
        options={options}
        selectedLines={selectedLines}
        lineAnnotations={lineAnnotations}
        renderAnnotation={renderAnnotation}
        disableWorkerPool
      />
      {canComment && selection !== null && draftRange === null && toolbarRect !== null && (
        <SelectionQuoteCommentToolbar
          rect={toolbarRect}
          isIgnoredTarget={isToolbarIgnoredTarget}
          onQuote={() => {
            if (onQuoteLines?.({ startLine: selection.start, endLine: selection.end }) === false) {
              return;
            }
            clearSelection();
          }}
          onComment={() => {
            setDraftRange({ startLine: selection.start, endLine: selection.end });
            setToolbarRect(null);
          }}
          onDismiss={clearSelection}
        />
      )}
    </div>
  );
}
