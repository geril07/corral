import { File } from "@pierre/diffs/react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useDarkTheme } from "./diff-theme.ts";

/** How long an opened line range stays highlighted before the viewer returns to rest. */
const REVEAL_HIGHLIGHT_MS = 2000;

export interface FileRevealTarget {
  line: number;
  endLine?: number | undefined;
  revealId: string | number;
}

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

/**
 * Read-only syntax-highlighted source, rendered by `@pierre/diffs`'s `File` view. The module owns
 * the scroll surface and header; this kit primitive owns the renderer, its line numbers/wrapping,
 * and the transient highlight when a caller opens the file at a line.
 */
export function FileSource({
  path,
  text,
  wrap,
  reveal,
  onRevealed,
  scrollContainer,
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
}) {
  const dark = useDarkTheme();
  const rootRef = useRef<HTMLDivElement>(null);
  const lastRevealId = useRef<string | number | undefined>(undefined);
  const highlightTimer = useRef<number | undefined>(undefined);
  const revealFrame = useRef<number | undefined>(undefined);
  const [highlight, setHighlight] = useState<{ start: number; end: number } | null>(null);
  const file = useMemo(() => ({ name: path, contents: text }), [path, text]);
  const options = useMemo(
    () => ({
      theme: { light: "pierre-light", dark: "pierre-dark" } as const,
      themeType: dark ? ("dark" as const) : ("light" as const),
      disableFileHeader: true,
      overflow: wrap ? ("wrap" as const) : ("scroll" as const),
    }),
    [dark, wrap],
  );
  const lineCount = useMemo(() => lineCountOf(text), [text]);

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

  return (
    <div ref={rootRef} style={FILE_SOURCE_STYLE}>
      <File file={file} options={options} selectedLines={highlight} disableWorkerPool />
    </div>
  );
}
