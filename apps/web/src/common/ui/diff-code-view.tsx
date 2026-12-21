import type { ChangeDiff, ChangeStatus } from "@corral/protocol/rpc";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type {
  CodeViewLineSelection,
  DiffLineAnnotation,
  FileContents,
  FileDiffMetadata,
  LineAnnotation,
  SelectedLineRange,
} from "@pierre/diffs";
export type { CodeViewLineSelection, DiffLineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { CodeView, type CodeViewHandle, type CodeViewItem } from "@pierre/diffs/react";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { copyText } from "../lib/clipboard.ts";
import { activationFromMouse } from "../lib/link-activation.ts";
import { cn } from "../lib/cn.ts";
import { Button } from "./button.tsx";
import { DiffWorkerPoolProvider } from "./diff-worker-pool.tsx";
import { placeholderFileDiff, type DiffPatchParseResult } from "./diff-patch.ts";
import { useDarkTheme } from "./diff-theme.ts";
import { DropdownMenuItem } from "./dropdown-menu.tsx";
import { Hint, HintGroup } from "./hint.tsx";
import { Icon } from "./icon.tsx";
import { IconButton } from "./icon-button.tsx";
import { MediaPreview } from "./media-preview.tsx";
import {
  ReviewCommentDraftCard,
  ReviewCommentInlineCard,
  SelectionQuoteCommentToolbar,
} from "./review-comment-inline.tsx";
import { RowMenu } from "./row-menu.tsx";
import { toast } from "./toast.tsx";

const LIGHT_THEME = "pierre-light";
const DARK_THEME = "pierre-dark";
const COPIED_MS = 1200;
const COPY_TOAST_MS = 3000;
const VIEWPORT_MARGIN = "600px";
const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "ico",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "webp",
]);

const HUNK_SEPARATOR_CSS =
  "[data-separator=line-info],[data-separator=line-info-basic]{height:24px;margin-block:0;}";

const DIFF_METRICS: CSSProperties & {
  "--diffs-font-size": string;
  "--diffs-line-height": string;
} = {
  "--diffs-font-size": "0.8125rem",
  "--diffs-line-height": "1.25rem",
};

const FILE_METRICS = {
  diffHeaderHeight: 36,
  hunkSeparatorHeight: 24,
  spacing: 0,
  paddingTop: 0,
  paddingBottom: 8,
};

// CodeView's default layout adds 8 px above the first item and between items; FILE_METRICS owns
// the per-file rhythm and the first header must start flush with the sidebar header.
const CODE_VIEW_LAYOUT = { paddingTop: 0, paddingBottom: 8, gap: 0 };

export type DiffCodeViewPatch =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | {
      readonly status: "ready";
      readonly diff: ChangeDiff;
      readonly parsed: DiffPatchParseResult;
    };

export interface DiffCodeViewFile {
  readonly path: string;
  readonly oldPath?: string | null | undefined;
  readonly status: ChangeStatus | "?";
  readonly additions: number;
  readonly deletions: number;
  readonly partial?: boolean | undefined;
  readonly binary?: boolean | undefined;
  readonly note?: string | null | undefined;
  readonly patch: DiffCodeViewPatch;
  /** Monotonic per-path counter bumped by the caller on every patch state change. */
  readonly patchVersion: number;
  /** The reload epoch the current patch state settled under. */
  readonly patchEpoch: number;
}

export interface DiffHoveredLine {
  readonly lineNumber: number;
  readonly side: "additions" | "deletions";
}

export type DiffReviewCommentSide = "old" | "new";

export interface DiffLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export type DiffCodeViewReviewProps = {
  /** Bump when the annotation records for this scope change. */
  readonly annotationRevision?: number | undefined;
  readonly annotations?:
    | ((path: string) => readonly DiffLineAnnotation<unknown>[] | undefined)
    | undefined;
  readonly renderAnnotation?:
    | ((
        annotation: DiffLineAnnotation<unknown>,
        fileDiff: FileDiffMetadata,
        path: string,
      ) => ReactNode)
    | undefined;
  /** Enables line selection, gutter `+`, floating toolbar, and inline diff comments. */
  readonly canComment?: boolean | undefined;
  /** Saved diff comments for the active comparison section. */
  readonly reviewComments?: readonly ReviewCommentRecord[] | undefined;
  readonly scopeKey?: string | undefined;
  readonly onQuoteLines?:
    | ((path: string, range: DiffLineRange, diffSide: DiffReviewCommentSide) => boolean | void)
    | undefined;
  readonly onAddComment?:
    | ((
        path: string,
        range: DiffLineRange,
        diffSide: DiffReviewCommentSide,
        comment: string,
      ) => boolean | void)
    | undefined;
  readonly onAddFileComment?: ((path: string, comment: string) => boolean | void) | undefined;
  readonly onEditComment?: ((id: string, comment: string) => void) | undefined;
  readonly onDeleteComment?: ((id: string) => void) | undefined;
  readonly enableLineSelection?: boolean | undefined;
  readonly enableGutterUtility?: boolean | undefined;
  readonly selectedLines?: CodeViewLineSelection | null | undefined;
  readonly onSelectedLinesChange?: ((selection: CodeViewLineSelection | null) => void) | undefined;
  readonly onLineSelectionStart?:
    | ((path: string, range: SelectedLineRange | null) => void)
    | undefined;
  readonly onLineSelectionChange?:
    | ((path: string, range: SelectedLineRange | null) => void)
    | undefined;
  readonly onLineSelectionEnd?:
    | ((path: string, range: SelectedLineRange | null) => void)
    | undefined;
  readonly onGutterUtilityClick?: ((path: string, range: SelectedLineRange) => void) | undefined;
  readonly renderGutterUtility?:
    | ((path: string, getHoveredLine: () => DiffHoveredLine | undefined) => ReactNode)
    | undefined;
};

export interface DiffCodeViewProps extends DiffCodeViewReviewProps {
  files: readonly DiffCodeViewFile[];
  expanded: ReadonlySet<string>;
  layout: "unified" | "split";
  wrap: boolean;
  reloadEpoch: number;
  onToggleCollapse: (path: string) => void;
  /** Called when an expanded, viewport-near file needs its patch loaded. */
  onRequestPatch: (path: string) => void;
  /** Reports when an expanded file header enters or leaves the viewport margin. */
  onNearViewportChange?: ((path: string, near: boolean) => void) | undefined;
  onRetryFile: (path: string) => void;
  onOpenFile: (path: string, options?: { alternate?: boolean | undefined }) => void | Promise<void>;
  onOpenEditor?: ((path: string) => void) | undefined;
  openLocation: "beside" | "current";
  /** The comparison-level error strip message currently displayed above the viewer, if any. */
  topErrorMessage?: string | undefined;
  loadImage?: ((path: string) => Promise<{ src: string; name: string } | undefined>) | undefined;
  ref?: Ref<DiffCodeViewHandle> | undefined;
}

export interface DiffCodeViewHandle {
  scrollToFile: (path: string) => void;
}

const EMPTY_ANNOTATIONS: readonly DiffLineAnnotation<unknown>[] = [];
const EMPTY_REVIEW_COMMENTS: readonly ReviewCommentRecord[] = [];

type ReviewAnnotationSide = "deletions" | "additions";

type ReviewAnnotationEntry =
  | { readonly kind: "comment"; readonly record: ReviewCommentRecord }
  | {
      readonly kind: "line-draft";
      readonly path: string;
      readonly range: DiffLineRange;
      readonly diffSide: DiffReviewCommentSide;
    }
  | { readonly kind: "file-draft"; readonly path: string }
  | { readonly kind: "special" };

interface ReviewAnnotationGroupMeta {
  readonly diffCodeViewReviewGroup: readonly ReviewAnnotationEntry[];
}

interface ReviewAnnotationGroup {
  readonly side: ReviewAnnotationSide;
  readonly lineNumber: number;
  readonly entries: ReviewAnnotationEntry[];
}

interface DiffLineSelectionState {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly diffSide: DiffReviewCommentSide;
  readonly codeViewRange: SelectedLineRange;
}

type ReviewDraftState =
  | {
      readonly kind: "line";
      readonly path: string;
      readonly startLine: number;
      readonly endLine: number;
      readonly diffSide: DiffReviewCommentSide;
    }
  | { readonly kind: "file"; readonly path: string };

function isReviewGroupMeta(value: unknown): value is ReviewAnnotationGroupMeta {
  return (
    typeof value === "object" &&
    value !== null &&
    "diffCodeViewReviewGroup" in value &&
    Array.isArray(value.diffCodeViewReviewGroup)
  );
}

function resolveCrossSideDiffSelection(
  parsed: FileDiffMetadata,
  range: SelectedLineRange,
  startSide: ReviewAnnotationSide,
  endSide: ReviewAnnotationSide,
  layout: "unified" | "split",
): {
  readonly startLine: number;
  readonly endLine: number;
  readonly side: ReviewAnnotationSide;
} | null {
  const rows: Array<{
    readonly oldLine: number | undefined;
    readonly newLine: number | undefined;
  }> = [];
  for (const hunk of parsed.hunks) {
    let oldLine = hunk.deletionStart;
    let newLine = hunk.additionStart;
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        for (let index = 0; index < content.lines; index += 1) {
          rows.push({ oldLine, newLine });
          oldLine += 1;
          newLine += 1;
        }
      } else if (layout === "split") {
        const rowCount = Math.max(content.deletions, content.additions);
        for (let index = 0; index < rowCount; index += 1) {
          rows.push({
            oldLine: index < content.deletions ? oldLine + index : undefined,
            newLine: index < content.additions ? newLine + index : undefined,
          });
        }
        oldLine += content.deletions;
        newLine += content.additions;
      } else {
        for (let index = 0; index < content.deletions; index += 1) {
          rows.push({ oldLine, newLine: undefined });
          oldLine += 1;
        }
        for (let index = 0; index < content.additions; index += 1) {
          rows.push({ oldLine: undefined, newLine });
          newLine += 1;
        }
      }
    }
  }
  const findRow = (lineNumber: number, side: ReviewAnnotationSide) =>
    rows.findIndex((row) =>
      side === "deletions" ? row.oldLine === lineNumber : row.newLine === lineNumber,
    );
  const startIndex = findRow(range.start, startSide);
  const endIndex = findRow(range.end, endSide);
  if (startIndex === -1 || endIndex === -1) return null;
  const span = rows.slice(Math.min(startIndex, endIndex), Math.max(startIndex, endIndex) + 1);
  let additionStart = Number.POSITIVE_INFINITY;
  let additionEnd = Number.NEGATIVE_INFINITY;
  for (const row of span) {
    if (row.newLine === undefined) continue;
    if (row.newLine < additionStart) additionStart = row.newLine;
    if (row.newLine > additionEnd) additionEnd = row.newLine;
  }
  if (Number.isFinite(additionStart) && Number.isFinite(additionEnd)) {
    return { startLine: additionStart, endLine: additionEnd, side: "additions" };
  }
  let deletionStart = Number.POSITIVE_INFINITY;
  let deletionEnd = Number.NEGATIVE_INFINITY;
  for (const row of span) {
    if (row.oldLine === undefined) continue;
    if (row.oldLine < deletionStart) deletionStart = row.oldLine;
    if (row.oldLine > deletionEnd) deletionEnd = row.oldLine;
  }
  if (Number.isFinite(deletionStart) && Number.isFinite(deletionEnd)) {
    return { startLine: deletionStart, endLine: deletionEnd, side: "deletions" };
  }
  return null;
}

function normalizeDiffSelection(
  range: SelectedLineRange,
  parsed: FileDiffMetadata | undefined,
  layout: "unified" | "split",
): {
  readonly startLine: number;
  readonly endLine: number;
  readonly diffSide: DiffReviewCommentSide;
  readonly codeViewRange: SelectedLineRange;
} | null {
  const crossSide =
    range.side !== undefined && range.endSide !== undefined && range.side !== range.endSide;
  const resolved =
    crossSide && parsed !== undefined && range.side !== undefined && range.endSide !== undefined
      ? resolveCrossSideDiffSelection(parsed, range, range.side, range.endSide, layout)
      : null;
  let side: ReviewAnnotationSide;
  let startLine: number;
  let endLine: number;
  if (resolved !== null) {
    side = resolved.side;
    startLine = resolved.startLine;
    endLine = resolved.endLine;
  } else {
    const rawSide = range.side ?? range.endSide ?? "additions";
    side = rawSide === "deletions" ? "deletions" : "additions";
    startLine = Math.min(range.start, range.end);
    endLine = Math.max(range.start, range.end);
  }
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || startLine <= 0) return null;
  return {
    startLine,
    endLine,
    diffSide: side === "deletions" ? "old" : "new",
    codeViewRange: { start: startLine, end: endLine, side },
  };
}

function diffLineExists(
  parsed: FileDiffMetadata,
  lineNumber: number,
  side: DiffReviewCommentSide,
): boolean {
  if (lineNumber <= 0) return false;
  for (const hunk of parsed.hunks) {
    if (side === "old") {
      if (
        hunk.deletionCount > 0 &&
        lineNumber >= hunk.deletionStart &&
        lineNumber < hunk.deletionStart + hunk.deletionCount
      ) {
        return true;
      }
    } else if (
      hunk.additionCount > 0 &&
      lineNumber >= hunk.additionStart &&
      lineNumber < hunk.additionStart + hunk.additionCount
    ) {
      return true;
    }
  }
  return false;
}

function fileAnnotationSide(
  parsed: FileDiffMetadata | undefined,
  status: DiffCodeViewFile["status"],
): ReviewAnnotationSide {
  return parsed?.type === "deleted" || (parsed === undefined && status === "D")
    ? "deletions"
    : "additions";
}

function sideForDiffSide(diffSide: DiffReviewCommentSide): ReviewAnnotationSide {
  return diffSide === "old" ? "deletions" : "additions";
}

function measureDiffLineRect(
  root: HTMLElement | null,
  path: string,
  lineNumber: number,
  diffSide: DiffReviewCommentSide,
): DOMRect | null {
  if (root === null || lineNumber <= 0) return null;
  const headers = root.querySelectorAll<HTMLElement>("[data-diff-path]");
  let host: HTMLElement | null = null;
  for (const header of headers) {
    if (header.dataset.diffPath !== path) continue;
    host = header.closest("diffs-container");
    break;
  }
  const shadowRoot = host?.shadowRoot;
  if (shadowRoot === null || shadowRoot === undefined) return null;
  const rows = shadowRoot.querySelectorAll<HTMLElement>(`[data-line="${lineNumber}"]`);
  for (const row of rows) {
    const code = row.closest("code");
    const inDeletions = code?.hasAttribute("data-deletions") === true;
    const inAdditions = code?.hasAttribute("data-additions") === true;
    let rowSide: ReviewAnnotationSide;
    if (inDeletions) rowSide = "deletions";
    else if (inAdditions) rowSide = "additions";
    else {
      const lineType = row.getAttribute("data-line-type");
      rowSide = lineType === "change-deletion" ? "deletions" : "additions";
    }
    if (rowSide !== sideForDiffSide(diffSide)) continue;
    const rect = row.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    return rect;
  }
  return null;
}

function reviewEntrySignature(entry: ReviewAnnotationEntry): string {
  switch (entry.kind) {
    case "comment": {
      const record = entry.record;
      return [
        "c",
        record.id,
        record.scope,
        record.outdated === true ? "o" : "n",
        record.startLine ?? "",
        record.endLine ?? "",
        record.diffSide ?? "",
        record.comment,
      ].join(":");
    }
    case "line-draft":
      return `ld:${entry.path}:${entry.diffSide}:${entry.range.startLine}-${entry.range.endLine}`;
    case "file-draft":
      return `fd:${entry.path}`;
    case "special":
      return "special";
  }
}

function parsedDiffFor(patch: DiffCodeViewPatch): FileDiffMetadata | undefined {
  if (patch.status !== "ready") return undefined;
  if (patch.diff.binary || patch.diff.text === null) return undefined;
  if (patch.parsed.kind !== "diff") return undefined;
  return patch.parsed.fileDiff;
}

function isImagePath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 && IMAGE_EXTENSIONS.has(name.slice(dot + 1));
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DiffCodeView({
  files,
  expanded,
  layout,
  wrap,
  reloadEpoch,
  onToggleCollapse,
  onRequestPatch,
  onNearViewportChange,
  onRetryFile,
  onOpenFile,
  onOpenEditor,
  openLocation,
  topErrorMessage,
  loadImage,
  annotationRevision,
  annotations,
  renderAnnotation: renderUserAnnotation,
  canComment,
  reviewComments,
  scopeKey,
  onQuoteLines,
  onAddComment,
  onAddFileComment,
  onEditComment,
  onDeleteComment,
  enableLineSelection = false,
  enableGutterUtility = false,
  selectedLines,
  onSelectedLinesChange,
  onLineSelectionStart,
  onLineSelectionChange,
  onLineSelectionEnd,
  onGutterUtilityClick,
  renderGutterUtility,
  ref,
}: DiffCodeViewProps) {
  const dark = useDarkTheme();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const codeViewRef = useRef<CodeViewHandle<unknown, undefined>>(null);
  const fileDraftRevealRef = useRef<number | undefined>(undefined);
  const draggingRef = useRef(false);
  const [versionCache] = useState(
    () => new Map<string, { signature: string; version: number; annotationsRef: unknown }>(),
  );
  const [lineSelection, setLineSelection] = useState<DiffLineSelectionState | null>(null);
  const [toolbarRect, setToolbarRect] = useState<DOMRect | null>(null);
  const [draft, setDraft] = useState<ReviewDraftState | null>(null);
  const filesByPath = useMemo(() => new Map(files.map((file) => [file.path, file])), [files]);
  const reviewingEnabled =
    canComment === true ||
    (canComment !== false &&
      (onQuoteLines !== undefined ||
        onAddComment !== undefined ||
        onAddFileComment !== undefined ||
        onEditComment !== undefined ||
        onDeleteComment !== undefined));
  const lineSelectionEnabled = reviewingEnabled || enableLineSelection;
  const gutterUtilityEnabled = reviewingEnabled || enableGutterUtility;

  const externalCallbacksRef = useRef({
    reviewingEnabled,
    onSelectedLinesChange,
    onLineSelectionStart,
    onLineSelectionChange,
    onLineSelectionEnd,
    onGutterUtilityClick,
    onQuoteLines,
    onAddComment,
    onAddFileComment,
    onEditComment,
    onDeleteComment,
  });
  useLayoutEffect(() => {
    externalCallbacksRef.current = {
      reviewingEnabled,
      onSelectedLinesChange,
      onLineSelectionStart,
      onLineSelectionChange,
      onLineSelectionEnd,
      onGutterUtilityClick,
      onQuoteLines,
      onAddComment,
      onAddFileComment,
      onEditComment,
      onDeleteComment,
    };
  });

  const clearSelection = useCallback(() => {
    setLineSelection(null);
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

  useImperativeHandle(
    ref,
    () => ({
      scrollToFile: (path) => {
        codeViewRef.current?.scrollTo({
          type: "item",
          id: path,
          align: "start",
          behavior: "instant",
        });
      },
    }),
    [],
  );

  const commentsByPath = useMemo(() => {
    const map = new Map<string, ReviewCommentRecord[]>();
    for (const record of reviewComments ?? EMPTY_REVIEW_COMMENTS) {
      if (record.source !== "diff") continue;
      if (record.scope === "selection" && record.comment.trim() === "") continue;
      const list = map.get(record.path);
      if (list === undefined) map.set(record.path, [record]);
      else list.push(record);
    }
    return map;
  }, [reviewComments]);

  const lastScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    if (!reviewingEnabled) {
      // oxlint-disable-next-line react/set-state-in-effect -- commenting disabled clears transient draft UI.
      setLineSelection(null);
      setToolbarRect(null);
      setDraft(null);
    }
  }, [reviewingEnabled]);

  useEffect(() => {
    if (lastScopeKeyRef.current === scopeKey) return;
    lastScopeKeyRef.current = scopeKey;
    setLineSelection(null);
    setToolbarRect(null);
    setDraft(null);
  }, [scopeKey]);

  useEffect(
    () => () => {
      if (fileDraftRevealRef.current !== undefined) {
        cancelAnimationFrame(fileDraftRevealRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (draft !== null && (!expanded.has(draft.path) || !filesByPath.has(draft.path))) {
      // oxlint-disable-next-line react/set-state-in-effect -- collapsing or removing a file discards its transient draft.
      setDraft(null);
    }
    if (
      lineSelection !== null &&
      (!expanded.has(lineSelection.path) || !filesByPath.has(lineSelection.path))
    ) {
      setLineSelection(null);
      setToolbarRect(null);
    }
  }, [draft, lineSelection, expanded, filesByPath]);

  const hasSelection = lineSelection !== null;
  const hasToolbar = toolbarRect !== null;
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null || !reviewingEnabled || (!hasSelection && !hasToolbar)) return undefined;
    const onScroll = () => {
      if (draggingRef.current) return;
      setLineSelection(null);
      setToolbarRect(null);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [hasSelection, hasToolbar, reviewingEnabled]);

  const parsedForPath = useCallback(
    (path: string): FileDiffMetadata | undefined => {
      const file = filesByPath.get(path);
      return file === undefined ? undefined : parsedDiffFor(file.patch);
    },
    [filesByPath],
  );

  const handleSelectionStartInternal = useCallback(
    (path: string, range: SelectedLineRange | null) => {
      draggingRef.current = true;
      setToolbarRect(null);
      if (range === null) {
        setLineSelection(null);
        return;
      }
      const normalized = normalizeDiffSelection(range, parsedForPath(path), layout);
      if (normalized === null) {
        setLineSelection(null);
        return;
      }
      setLineSelection({ path, ...normalized });
    },
    [layout, parsedForPath],
  );

  const handleSelectionChangeInternal = useCallback(
    (path: string, range: SelectedLineRange | null) => {
      if (range === null) {
        setLineSelection(null);
        setToolbarRect(null);
        return;
      }
      const normalized = normalizeDiffSelection(range, parsedForPath(path), layout);
      if (normalized === null) {
        setLineSelection(null);
        return;
      }
      setLineSelection({ path, ...normalized });
    },
    [layout, parsedForPath],
  );

  const handleSelectionEndInternal = useCallback(
    (path: string, range: SelectedLineRange | null) => {
      draggingRef.current = false;
      if (range === null) {
        setLineSelection(null);
        setToolbarRect(null);
        return;
      }
      const normalized = normalizeDiffSelection(range, parsedForPath(path), layout);
      if (normalized === null) {
        setLineSelection(null);
        setToolbarRect(null);
        return;
      }
      setLineSelection({ path, ...normalized });
      setToolbarRect(
        measureDiffLineRect(rootRef.current, path, normalized.endLine, normalized.diffSide),
      );
    },
    [layout, parsedForPath],
  );

  const handleGutterClickInternal = useCallback(
    (path: string, range: SelectedLineRange) => {
      draggingRef.current = false;
      const normalized = normalizeDiffSelection(range, parsedForPath(path), layout);
      if (normalized === null) return;
      setLineSelection({ path, ...normalized });
      setToolbarRect(null);
      setDraft({
        kind: "line",
        path,
        startLine: normalized.startLine,
        endLine: normalized.endLine,
        diffSide: normalized.diffSide,
      });
    },
    [layout, parsedForPath],
  );

  const submitLineDraft = useCallback(
    (path: string, range: DiffLineRange, diffSide: DiffReviewCommentSide, comment: string) => {
      const accepted = externalCallbacksRef.current.onAddComment?.(path, range, diffSide, comment);
      if (accepted === false) return;
      setDraft(null);
      setLineSelection(null);
      setToolbarRect(null);
    },
    [],
  );

  const cancelDraft = useCallback(() => {
    setDraft(null);
    setLineSelection(null);
    setToolbarRect(null);
  }, []);

  const submitFileDraft = useCallback((path: string, comment: string) => {
    const accepted = externalCallbacksRef.current.onAddFileComment?.(path, comment);
    if (accepted === false) return;
    setDraft(null);
  }, []);

  const cancelFileDraft = useCallback(() => {
    setDraft(null);
  }, []);

  const openFileDraft = useCallback(
    (path: string) => {
      if (!externalCallbacksRef.current.reviewingEnabled) return;
      setLineSelection(null);
      setToolbarRect(null);
      setDraft({ kind: "file", path });
      if (!expanded.has(path)) onToggleCollapse(path);
      if (fileDraftRevealRef.current !== undefined) {
        cancelAnimationFrame(fileDraftRevealRef.current);
      }
      let scrolled = false;
      let attempts = 0;
      const reveal = () => {
        const field = rootRef.current?.querySelector<HTMLTextAreaElement>(
          "[data-file-draft] textarea",
        );
        if (field === null || field === undefined) {
          if (attempts < 60) {
            attempts += 1;
            fileDraftRevealRef.current = requestAnimationFrame(reveal);
          } else {
            fileDraftRevealRef.current = undefined;
          }
          return;
        }
        if (!scrolled) {
          scrolled = true;
          codeViewRef.current?.scrollTo({
            type: "item",
            id: path,
            align: "start",
            behavior: "instant",
          });
        }
        field.focus({ preventScroll: true });
        if (document.activeElement !== field) {
          // The annotation's slot only enters the flat tree after CodeView renders the item at
          // the top; retry on the following frame until focus actually lands.
          if (attempts < 60) {
            attempts += 1;
            fileDraftRevealRef.current = requestAnimationFrame(reveal);
          } else {
            fileDraftRevealRef.current = undefined;
          }
          return;
        }
        field.scrollIntoView({ block: "nearest" });
        fileDraftRevealRef.current = undefined;
      };
      fileDraftRevealRef.current = requestAnimationFrame(reveal);
    },
    [expanded, onToggleCollapse],
  );

  const hasOpenEditor = onOpenEditor !== undefined;
  const canAddFileComment = reviewingEnabled && onAddFileComment !== undefined;

  const items = useMemo(() => {
    const nextVersions = new Map<
      string,
      { signature: string; version: number; annotationsRef: unknown }
    >();
    const result: CodeViewItem<unknown>[] = [];
    for (const file of files) {
      const collapsed = !expanded.has(file.path);
      const parsed = parsedDiffFor(file.patch);
      const special = parsed === undefined;
      const userAnnotations =
        !collapsed && annotations !== undefined
          ? (annotations(file.path) ?? EMPTY_ANNOTATIONS)
          : EMPTY_ANNOTATIONS;
      const internalAnnotations: DiffLineAnnotation<unknown>[] = [];
      let reviewSignature = "";
      if (!collapsed) {
        const groups = new Map<string, ReviewAnnotationGroup>();
        const addEntry = (
          side: ReviewAnnotationSide,
          lineNumber: number,
          entry: ReviewAnnotationEntry,
        ) => {
          const key = `${side}:${lineNumber}`;
          const existing = groups.get(key);
          if (existing === undefined) {
            groups.set(key, { side, lineNumber, entries: [entry] });
          } else {
            existing.entries.push(entry);
          }
        };
        const fileSide = fileAnnotationSide(parsed, file.status);
        if (draft?.kind === "file" && draft.path === file.path) {
          addEntry(fileSide, 0, { kind: "file-draft", path: file.path });
        }
        const fileComments = commentsByPath.get(file.path);
        if (fileComments !== undefined) {
          for (const record of fileComments) {
            if (record.scope === "file") {
              addEntry(fileSide, 0, { kind: "comment", record });
              continue;
            }
            if (record.comment.trim() === "") continue;
            const diffSide: DiffReviewCommentSide = record.diffSide === "old" ? "old" : "new";
            const rawAnchor = record.endLine ?? record.startLine;
            const anchored =
              parsed !== undefined &&
              rawAnchor !== undefined &&
              diffLineExists(parsed, rawAnchor, diffSide);
            const anchorLine = anchored && rawAnchor !== undefined ? rawAnchor : 0;
            addEntry(anchored ? sideForDiffSide(diffSide) : fileSide, anchorLine, {
              kind: "comment",
              record,
            });
          }
        }
        if (draft?.kind === "line" && draft.path === file.path) {
          addEntry(sideForDiffSide(draft.diffSide), draft.endLine, {
            kind: "line-draft",
            path: draft.path,
            range: { startLine: draft.startLine, endLine: draft.endLine },
            diffSide: draft.diffSide,
          });
        }
        if (special) {
          addEntry(fileSide, 0, { kind: "special" });
        }
        for (const group of groups.values()) {
          internalAnnotations.push({
            side: group.side,
            lineNumber: group.lineNumber,
            metadata: {
              diffCodeViewReviewGroup: group.entries,
            } satisfies ReviewAnnotationGroupMeta,
          });
          reviewSignature += `${group.side}:${group.lineNumber}[${group.entries
            .map(reviewEntrySignature)
            .join(",")}];`;
        }
      }
      const itemAnnotations = [...internalAnnotations, ...userAnnotations];
      const signature = [
        collapsed ? "collapsed" : "expanded",
        reloadEpoch,
        file.patchVersion,
        file.patch.status,
        file.status,
        file.additions,
        file.deletions,
        file.partial === true ? "partial" : "",
        openLocation,
        hasOpenEditor ? "editor" : "",
        canAddFileComment ? "comment" : "",
        annotationRevision ?? "",
        annotations === undefined ? "" : String(itemAnnotations.length),
        reviewSignature,
      ].join("|");
      const previous = versionCache.get(file.path);
      const annotationsChanged =
        annotations !== undefined &&
        previous !== undefined &&
        previous.annotationsRef !== userAnnotations;
      const version =
        previous !== undefined && previous.signature === signature && !annotationsChanged
          ? previous.version
          : (previous?.version ?? 0) + 1;
      nextVersions.set(file.path, {
        signature,
        version,
        annotationsRef: userAnnotations,
      });
      const fileDiff = parsed ?? placeholderFileDiff(file.path, `diff-placeholder:${file.path}`);
      result.push({
        id: file.path,
        type: "diff",
        fileDiff,
        version,
        collapsed,
        annotations: itemAnnotations,
      });
    }
    versionCache.clear();
    for (const [path, entry] of nextVersions) versionCache.set(path, entry);
    return result;
  }, [
    files,
    expanded,
    reloadEpoch,
    annotationRevision,
    annotations,
    versionCache,
    commentsByPath,
    draft,
    openLocation,
    hasOpenEditor,
    canAddFileComment,
  ]);

  // The header portals read the latest file and collapse state from this ref so the render
  // callback identity stays stable; each item's version bumps when its own header data changes.
  const headerInputsRef = useRef({
    filesByPath,
    expanded,
    reloadEpoch,
    openLocation,
    onToggleCollapse,
    onRequestPatch,
    onNearViewportChange,
    onOpenFile,
    onOpenEditor,
    openFileDraft,
    reviewingEnabled,
    onAddFileComment,
  });
  useLayoutEffect(() => {
    headerInputsRef.current = {
      filesByPath,
      expanded,
      reloadEpoch,
      openLocation,
      onToggleCollapse,
      onRequestPatch,
      onNearViewportChange,
      onOpenFile,
      onOpenEditor,
      openFileDraft,
      reviewingEnabled,
      onAddFileComment,
    };
  });

  const toggleCollapseForPath = useCallback((path: string) => {
    headerInputsRef.current.onToggleCollapse(path);
  }, []);
  const requestPatchForPath = useCallback((path: string) => {
    headerInputsRef.current.onRequestPatch(path);
  }, []);
  const reportNearViewport = useCallback((path: string, near: boolean) => {
    headerInputsRef.current.onNearViewportChange?.(path, near);
  }, []);
  const openFileForPath = useCallback(
    (path: string, options?: { alternate?: boolean | undefined }) => {
      void headerInputsRef.current.onOpenFile(path, options);
    },
    [],
  );
  const openEditorForPath = useCallback((path: string) => {
    headerInputsRef.current.onOpenEditor?.(path);
  }, []);
  const addFileCommentForPath = useCallback((path: string) => {
    headerInputsRef.current.openFileDraft(path);
  }, []);

  const renderCustomHeader = useCallback(
    (item: CodeViewItem<unknown>) => {
      const current = headerInputsRef.current;
      const file = current.filesByPath.get(item.id);
      if (file === undefined) return null;
      return (
        <DiffFileHeader
          path={file.path}
          status={file.status}
          additions={file.additions}
          deletions={file.deletions}
          truncated={isTruncated(file)}
          patchStatus={file.patch.status}
          patchEpoch={file.patchEpoch}
          expanded={current.expanded.has(file.path)}
          reloadEpoch={current.reloadEpoch}
          scrollRoot={scrollRef}
          openLocation={current.openLocation}
          onToggleCollapse={toggleCollapseForPath}
          onRequestPatch={requestPatchForPath}
          onNearViewportChange={reportNearViewport}
          onOpenFile={openFileForPath}
          onOpenEditor={current.onOpenEditor === undefined ? undefined : openEditorForPath}
          onAddFileComment={
            current.reviewingEnabled && current.onAddFileComment !== undefined
              ? addFileCommentForPath
              : undefined
          }
        />
      );
    },
    [
      toggleCollapseForPath,
      requestPatchForPath,
      reportNearViewport,
      openFileForPath,
      openEditorForPath,
      addFileCommentForPath,
    ],
  );

  const renderAnnotation = useCallback(
    (
      annotation: LineAnnotation<unknown> | DiffLineAnnotation<unknown>,
      fileDiff: FileDiffMetadata | FileContents,
      item: CodeViewItem<unknown>,
    ) => {
      if (isReviewGroupMeta(annotation.metadata)) {
        const file = filesByPath.get(item.id);
        if (file === undefined) return null;
        return (
          <Fragment>
            {annotation.metadata.diffCodeViewReviewGroup.map((entry, index) => {
              switch (entry.kind) {
                case "comment":
                  return (
                    <ReviewCommentInlineCard
                      key={`comment:${entry.record.id}:${index}`}
                      record={entry.record}
                      onEdit={(id, nextComment) =>
                        externalCallbacksRef.current.onEditComment?.(id, nextComment)
                      }
                      onDelete={(id) => externalCallbacksRef.current.onDeleteComment?.(id)}
                    />
                  );
                case "line-draft":
                  return (
                    <div
                      key={`line-draft:${entry.path}:${entry.range.startLine}-${entry.range.endLine}`}
                      className="my-1.5 mx-3 max-w-2xl"
                    >
                      <ReviewCommentDraftCard
                        onSubmit={(comment) =>
                          submitLineDraft(entry.path, entry.range, entry.diffSide, comment)
                        }
                        onCancel={cancelDraft}
                      />
                    </div>
                  );
                case "file-draft":
                  return (
                    <div
                      key={`file-draft:${entry.path}`}
                      data-file-draft=""
                      className="my-1.5 mx-3 max-w-2xl"
                    >
                      <ReviewCommentDraftCard
                        onSubmit={(comment) => submitFileDraft(entry.path, comment)}
                        onCancel={cancelFileDraft}
                      />
                    </div>
                  );
                case "special":
                  return (
                    <DiffSpecialBody
                      key={`special:${file.path}:${reloadEpoch}`}
                      file={file}
                      reloadEpoch={reloadEpoch}
                      topErrorMessage={topErrorMessage}
                      loadImage={loadImage}
                      onRetry={() => onRetryFile(file.path)}
                    />
                  );
              }
            })}
          </Fragment>
        );
      }
      if (!("side" in annotation) || !("hunks" in fileDiff)) return null;
      return renderUserAnnotation?.(annotation, fileDiff, item.id) ?? null;
    },
    [
      filesByPath,
      loadImage,
      onRetryFile,
      reloadEpoch,
      renderUserAnnotation,
      submitLineDraft,
      cancelDraft,
      submitFileDraft,
      cancelFileDraft,
      topErrorMessage,
    ],
  );

  const renderGutterUtilityProp = useCallback(
    (getHoveredLine: () => DiffHoveredLine | undefined, item: CodeViewItem<unknown>) =>
      renderGutterUtility?.(item.id, getHoveredLine) ?? null,
    [renderGutterUtility],
  );

  const options = useMemo(
    () => ({
      theme: dark ? DARK_THEME : LIGHT_THEME,
      themeType: dark ? ("dark" as const) : ("light" as const),
      diffStyle: layout === "split" ? ("split" as const) : ("unified" as const),
      overflow: wrap ? ("wrap" as const) : ("scroll" as const),
      lineDiffType: "none" as const,
      stickyHeaders: true,
      hunkSeparators: "line-info" as const,
      layout: CODE_VIEW_LAYOUT,
      itemMetrics: FILE_METRICS,
      unsafeCSS: HUNK_SEPARATOR_CSS,
      enableLineSelection: lineSelectionEnabled,
      enableGutterUtility: gutterUtilityEnabled,
      onLineSelectionStart: (
        range: SelectedLineRange | null,
        context: { item: { id: string } },
      ) => {
        const callbacks = externalCallbacksRef.current;
        if (callbacks.reviewingEnabled) handleSelectionStartInternal(context.item.id, range);
        callbacks.onLineSelectionStart?.(context.item.id, range);
      },
      onLineSelectionChange: (
        range: SelectedLineRange | null,
        context: { item: { id: string } },
      ) => {
        const callbacks = externalCallbacksRef.current;
        if (callbacks.reviewingEnabled) handleSelectionChangeInternal(context.item.id, range);
        callbacks.onLineSelectionChange?.(context.item.id, range);
      },
      onLineSelectionEnd: (range: SelectedLineRange | null, context: { item: { id: string } }) => {
        const callbacks = externalCallbacksRef.current;
        if (callbacks.reviewingEnabled) handleSelectionEndInternal(context.item.id, range);
        callbacks.onLineSelectionEnd?.(context.item.id, range);
      },
      ...(renderGutterUtility === undefined
        ? {
            onGutterUtilityClick: (range: SelectedLineRange, context: { item: { id: string } }) => {
              const callbacks = externalCallbacksRef.current;
              if (callbacks.reviewingEnabled) handleGutterClickInternal(context.item.id, range);
              callbacks.onGutterUtilityClick?.(context.item.id, range);
            },
          }
        : {}),
    }),
    [
      dark,
      layout,
      wrap,
      lineSelectionEnabled,
      gutterUtilityEnabled,
      renderGutterUtility,
      handleSelectionStartInternal,
      handleSelectionChangeInternal,
      handleSelectionEndInternal,
      handleGutterClickInternal,
    ],
  );

  const topRenderGutterUtility =
    renderGutterUtility === undefined ? undefined : renderGutterUtilityProp;

  const internalSelectedLines: CodeViewLineSelection | null =
    draft?.kind === "line"
      ? {
          id: draft.path,
          range: {
            start: draft.startLine,
            end: draft.endLine,
            side: sideForDiffSide(draft.diffSide),
          },
        }
      : lineSelection !== null
        ? { id: lineSelection.path, range: lineSelection.codeViewRange }
        : null;

  return (
    <DiffWorkerPoolProvider>
      <HintGroup>
        <div ref={rootRef} className="relative min-h-0 min-w-0 flex-1">
          <CodeView
            ref={codeViewRef}
            containerRef={scrollRef}
            className="diff-code-view-surface h-full min-h-0 min-w-0 overflow-auto bg-canvas"
            style={DIFF_METRICS}
            items={items}
            options={options}
            renderCustomHeader={renderCustomHeader}
            renderAnnotation={renderAnnotation}
            {...(topRenderGutterUtility === undefined
              ? {}
              : { renderGutterUtility: topRenderGutterUtility })}
            {...(reviewingEnabled
              ? { selectedLines: internalSelectedLines }
              : selectedLines === undefined
                ? {}
                : { selectedLines })}
            {...(onSelectedLinesChange === undefined ? {} : { onSelectedLinesChange })}
          />
          {reviewingEnabled && lineSelection !== null && draft === null && toolbarRect !== null && (
            <SelectionQuoteCommentToolbar
              rect={toolbarRect}
              isIgnoredTarget={isToolbarIgnoredTarget}
              onQuote={() => {
                const current = lineSelection;
                if (current === null) return;
                const accepted = externalCallbacksRef.current.onQuoteLines?.(
                  current.path,
                  { startLine: current.startLine, endLine: current.endLine },
                  current.diffSide,
                );
                if (accepted === false) return;
                clearSelection();
              }}
              onComment={() => {
                const current = lineSelection;
                if (current === null) return;
                setDraft({
                  kind: "line",
                  path: current.path,
                  startLine: current.startLine,
                  endLine: current.endLine,
                  diffSide: current.diffSide,
                });
                setToolbarRect(null);
              }}
              onDismiss={clearSelection}
            />
          )}
        </div>
      </HintGroup>
    </DiffWorkerPoolProvider>
  );
}

function isTruncated(file: DiffCodeViewFile): boolean {
  return file.partial === true || (file.patch.status === "ready" && file.patch.diff.truncated);
}

function statusGlyph(status: ChangeStatus | "?"): string {
  return status === "?" ? "?" : status;
}

const STATUS_TONE: Readonly<Record<string, string>> = {
  A: "text-status-done",
  D: "text-destructive",
  M: "text-muted-foreground",
  R: "text-status-working",
  "?": "text-faint",
};

const DiffFileHeader = memo(function DiffFileHeader({
  path,
  status: fileStatus,
  additions,
  deletions,
  truncated,
  patchStatus,
  patchEpoch,
  expanded,
  reloadEpoch,
  scrollRoot,
  openLocation,
  onToggleCollapse,
  onRequestPatch,
  onNearViewportChange,
  onOpenFile,
  onOpenEditor,
  onAddFileComment,
}: {
  path: string;
  status: DiffCodeViewFile["status"];
  additions: number;
  deletions: number;
  truncated: boolean;
  patchStatus: DiffCodeViewFile["patch"]["status"];
  patchEpoch: number;
  expanded: boolean;
  reloadEpoch: number;
  scrollRoot: RefObject<HTMLDivElement | null>;
  openLocation: "beside" | "current";
  onToggleCollapse: (path: string) => void;
  onRequestPatch: (path: string) => void;
  onNearViewportChange?: ((path: string, near: boolean) => void) | undefined;
  onOpenFile: (path: string, options?: { alternate?: boolean | undefined }) => void | Promise<void>;
  onOpenEditor?: ((path: string) => void) | undefined;
  onAddFileComment?: ((path: string) => void) | undefined;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const nearRef = useRef(false);
  const latestRef = useRef({
    path,
    expanded,
    patchStatus,
    patchEpoch,
    reloadEpoch,
    onRequestPatch,
  });
  const onNearViewportChangeRef = useRef(onNearViewportChange);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);

  useLayoutEffect(() => {
    latestRef.current = {
      path,
      expanded,
      patchStatus,
      patchEpoch,
      reloadEpoch,
      onRequestPatch,
    };
    onNearViewportChangeRef.current = onNearViewportChange;
  });

  useEffect(
    () => () => {
      window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  const maybeRequestPatch = useCallback(() => {
    const current = latestRef.current;
    if (!current.expanded || !nearRef.current) return;
    if (current.patchStatus === "idle" || current.patchEpoch !== current.reloadEpoch) {
      current.onRequestPatch(current.path);
    }
  }, []);

  useEffect(() => {
    const releaseNear = () => {
      if (!nearRef.current) return;
      nearRef.current = false;
      onNearViewportChangeRef.current?.(path, false);
    };
    const reportNear = (isNear: boolean) => {
      if (nearRef.current === isNear) return;
      nearRef.current = isNear;
      onNearViewportChangeRef.current?.(path, isNear);
      if (isNear) maybeRequestPatch();
    };
    if (!expanded) {
      releaseNear();
      return undefined;
    }
    const node = rootRef.current;
    if (node === null) return undefined;
    if (typeof IntersectionObserver === "undefined") {
      reportNear(true);
      return releaseNear;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry !== undefined) reportNear(entry.isIntersecting);
      },
      { root: scrollRoot.current ?? null, rootMargin: VIEWPORT_MARGIN },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      releaseNear();
    };
  }, [expanded, maybeRequestPatch, path, scrollRoot]);

  useEffect(() => {
    if (!expanded || !nearRef.current) return;
    if (patchStatus === "idle" || patchEpoch !== reloadEpoch) onRequestPatch(path);
  }, [expanded, patchStatus, patchEpoch, reloadEpoch, onRequestPatch, path]);

  const copyPath = () => {
    void copyText(path, "Copied").then((outcome) => {
      if (outcome.outcome === "refused") {
        toast.add({ title: outcome.message, type: "error", priority: "high" });
        return;
      }
      setCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
    });
  };

  const copyPathWithToast = () => {
    void copyText(path, "Path copied").then((outcome) => {
      const failed = outcome.outcome === "refused";
      toast.add({
        title: outcome.message,
        type: failed ? "error" : "success",
        priority: failed ? "high" : "low",
        timeout: COPY_TOAST_MS,
      });
    });
  };

  const status = statusGlyph(fileStatus);

  return (
    <div
      ref={rootRef}
      data-diff-file-header="true"
      data-diff-path={path}
      className="sticky top-0 z-10 flex h-9 min-w-0 items-center gap-1 bg-canvas ps-1 pe-1.5 shadow-[inset_0_-1px_0_var(--border)]"
      onClick={(event) => {
        if (
          !(event.currentTarget instanceof Node) ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        ) {
          return;
        }
        if (
          event.target instanceof Element &&
          event.target.closest("[data-diff-header-action]") !== null
        ) {
          return;
        }
        onToggleCollapse(path);
      }}
    >
      <IconButton
        label={expanded ? "Collapse diff" : "Expand diff"}
        icon={expanded ? "collapse" : "expand"}
        size="chrome"
        data-diff-header-action="true"
        onClick={(event) => {
          event.stopPropagation();
          onToggleCollapse(path);
        }}
      />
      <span
        className={cn(
          "w-3 shrink-0 text-center font-mono text-xs font-label",
          STATUS_TONE[status] ?? "text-muted-foreground",
        )}
        aria-hidden="true"
      >
        {status}
      </span>
      <RowMenu
        label={`File actions for ${path}`}
        trigger={
          <button
            type="button"
            data-diff-header-action="true"
            className="min-w-0 shrink truncate rounded-sm text-left font-mono text-xs text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            title={path}
            onClick={(event) => {
              event.stopPropagation();
              if (event.button !== 0) return;
              const activation = activationFromMouse(event);
              if (activation === undefined) return;
              if (activation === "default") {
                onToggleCollapse(path);
                return;
              }
              if (activation === "editor") onOpenEditor?.(path);
              else void onOpenFile(path, { alternate: true });
            }}
            onAuxClick={(event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              event.stopPropagation();
              void onOpenFile(path, { alternate: true });
            }}
          >
            {path}
          </button>
        }
        renderMenu={() => (
          <>
            <DropdownMenuItem onClick={() => void onOpenFile(path)}>Open</DropdownMenuItem>
            <DropdownMenuItem onClick={() => void onOpenFile(path, { alternate: true })}>
              {openLocation === "current" ? "Open to side" : "Open in this group"}
            </DropdownMenuItem>
            {onOpenEditor !== undefined && (
              <DropdownMenuItem onClick={() => onOpenEditor(path)}>Open in editor</DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={copyPathWithToast}>Copy relative path</DropdownMenuItem>
          </>
        )}
      />
      <span className="min-w-0 flex-1" aria-hidden="true" />
      <span
        className="diff-file-header-counts shrink-0 font-mono text-xs tabular-nums"
        aria-hidden="true"
      >
        <span className="text-status-done">+{additions}</span>{" "}
        <span className="text-destructive">-{deletions}</span>
      </span>
      {onAddFileComment !== undefined && (
        <IconButton
          label="Comment on file"
          icon="comment"
          size="chrome"
          data-diff-header-action="true"
          onClick={(event) => {
            event.stopPropagation();
            onAddFileComment(path);
          }}
        />
      )}
      <IconButton
        label={copied ? "Copied" : "Copy path"}
        icon={copied ? "status-done" : "copy"}
        size="chrome"
        data-diff-header-action="true"
        onClick={(event) => {
          event.stopPropagation();
          copyPath();
        }}
      />
      {truncated ? (
        <Hint content="Diff truncated. Totals include all changes.">
          <span
            data-diff-header-action="true"
            role="img"
            aria-label="Diff truncated. Totals include all changes."
            className="inline-flex size-7 shrink-0 items-center justify-center text-muted-foreground"
          >
            <Icon name="info" size="chrome" />
          </span>
        </Hint>
      ) : null}
    </div>
  );
});

function DiffSpecialBody({
  file,
  reloadEpoch,
  topErrorMessage,
  loadImage,
  onRetry,
}: {
  file: DiffCodeViewFile;
  reloadEpoch: number;
  topErrorMessage?: string | undefined;
  loadImage?: ((path: string) => Promise<{ src: string; name: string } | undefined>) | undefined;
  onRetry: () => void;
}) {
  const { patch } = file;
  if (patch.status === "idle" || patch.status === "loading") {
    return <LoadingBars />;
  }
  if (patch.status === "error") {
    if (topErrorMessage !== undefined && patch.message === topErrorMessage) {
      return <div className="p-3 text-xs text-muted-foreground">{patch.message}</div>;
    }
    return (
      <div role="alert" className="flex flex-col items-start gap-2 p-3 text-xs">
        <span className="text-destructive">{patch.message}</span>
        <Button variant="outline" size="xs" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }
  const diff = patch.diff;
  if (file.binary === true || diff.binary) {
    return <BinaryBody key={reloadEpoch} file={file} diff={diff} loadImage={loadImage} />;
  }
  if (diff.text === null) {
    return (
      <div className="p-3 text-xs text-muted-foreground">
        {diff.note ?? file.note ?? "No diff to show."}
      </div>
    );
  }
  return <RawPatchBody text={diff.text} />;
}

function LoadingBars() {
  return (
    <div role="status" aria-label="Loading diff" className="flex flex-col gap-2 p-3">
      <div className="h-3 w-3/4 rounded-sm bg-layer-02" />
      <div className="h-3 w-1/2 rounded-sm bg-layer-02" />
      <div className="h-3 w-5/6 rounded-sm bg-layer-02" />
    </div>
  );
}

function RawPatchBody({ text }: { text: string }) {
  return (
    <div className="min-w-0 p-3">
      <p className="m-0 mb-2 text-xs text-muted-foreground">Showing raw patch.</p>
      <pre className="m-0 max-h-96 overflow-auto rounded-sm border border-border bg-layer-01 p-2 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
        {text}
      </pre>
    </div>
  );
}

function BinaryBody({
  file,
  diff,
  loadImage,
}: {
  file: DiffCodeViewFile;
  diff: ChangeDiff;
  loadImage?: ((path: string) => Promise<{ src: string; name: string } | undefined>) | undefined;
}) {
  const [image, setImage] = useState<{ src: string; name: string } | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const canPreview = isImagePath(file.path) && loadImage !== undefined && !failed;

  useEffect(() => {
    if (!canPreview || loadImage === undefined) return undefined;
    let live = true;
    loadImage(file.path).then(
      (result) => {
        if (!live) return;
        if (result === undefined) setFailed(true);
        else setImage(result);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [canPreview, file.path, loadImage]);

  if (image !== undefined && !failed) {
    return (
      <div className="min-w-0 p-3">
        <MediaPreview
          media={{ kind: "image", src: image.src, name: image.name }}
          onError={() => setFailed(true)}
        />
      </div>
    );
  }
  const size = diff.size;
  const note = diff.note ?? file.note;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 p-3 text-xs text-muted-foreground">
      <span>Binary file</span>
      {size !== null && <span>{formatByteSize(size)}</span>}
      {note !== null && note !== undefined && note !== "" && <span>{note}</span>}
    </div>
  );
}
