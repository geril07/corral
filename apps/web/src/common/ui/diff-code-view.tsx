import type { ChangeDiff, ChangeStatus } from "@corral/protocol/rpc";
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
  useCallback,
  useEffect,
  useImperativeHandle,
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
import { Hint } from "./hint.tsx";
import { Icon } from "./icon.tsx";
import { IconButton } from "./icon-button.tsx";
import { MediaPreview } from "./media-preview.tsx";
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
  diffHeaderHeight: 32,
  hunkSeparatorHeight: 24,
  spacing: 0,
  paddingTop: 0,
  paddingBottom: 8,
};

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
  readonly onAddFileComment?: ((path: string) => void) | undefined;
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
  loadImage?: ((path: string) => Promise<{ src: string; name: string } | undefined>) | undefined;
  ref?: Ref<DiffCodeViewHandle> | undefined;
}

export interface DiffCodeViewHandle {
  scrollToFile: (path: string) => void;
}

interface SpecialAnnotationMeta {
  readonly diffCodeViewSpecial: true;
}

const SPECIAL_ANNOTATION_META: SpecialAnnotationMeta = { diffCodeViewSpecial: true };
const EMPTY_ANNOTATIONS: readonly DiffLineAnnotation<unknown>[] = [];

function isSpecialMeta(value: unknown): value is SpecialAnnotationMeta {
  return (
    typeof value === "object" &&
    value !== null &&
    "diffCodeViewSpecial" in value &&
    value.diffCodeViewSpecial === true
  );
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
  loadImage,
  annotationRevision,
  annotations,
  renderAnnotation: renderUserAnnotation,
  onAddFileComment,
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
  const scrollRef = useRef<HTMLDivElement>(null);
  const codeViewRef = useRef<CodeViewHandle<unknown, undefined>>(null);
  const [versionCache] = useState(
    () => new Map<string, { signature: string; version: number; annotationsRef: unknown }>(),
  );
  const filesByPath = useMemo(() => new Map(files.map((file) => [file.path, file])), [files]);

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
      const specialAnnotations: DiffLineAnnotation<unknown>[] =
        !collapsed && special
          ? [{ side: "additions", lineNumber: 0, metadata: SPECIAL_ANNOTATION_META }]
          : [];
      const itemAnnotations = [...userAnnotations, ...specialAnnotations];
      const signature = [
        collapsed ? "collapsed" : "expanded",
        reloadEpoch,
        file.patchVersion,
        file.patch.status,
        file.status,
        file.additions,
        file.deletions,
        file.partial === true ? "partial" : "",
        annotationRevision ?? "",
        annotations === undefined ? "" : String(itemAnnotations.length),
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
  }, [files, expanded, reloadEpoch, annotationRevision, annotations, versionCache]);

  const renderCustomHeader = useCallback(
    (item: CodeViewItem<unknown>) => {
      const file = filesByPath.get(item.id);
      if (file === undefined) return null;
      return (
        <DiffFileHeader
          file={file}
          expanded={expanded.has(file.path)}
          reloadEpoch={reloadEpoch}
          scrollRoot={scrollRef}
          openLocation={openLocation}
          onToggleCollapse={() => onToggleCollapse(file.path)}
          onRequestPatch={() => onRequestPatch(file.path)}
          onNearViewportChange={onNearViewportChange}
          onRetry={() => onRetryFile(file.path)}
          onOpenFile={(options) => onOpenFile(file.path, options)}
          onOpenEditor={onOpenEditor === undefined ? undefined : () => onOpenEditor(file.path)}
          onAddFileComment={
            onAddFileComment === undefined ? undefined : () => onAddFileComment(file.path)
          }
        />
      );
    },
    [
      filesByPath,
      expanded,
      reloadEpoch,
      openLocation,
      onToggleCollapse,
      onRequestPatch,
      onNearViewportChange,
      onRetryFile,
      onOpenFile,
      onOpenEditor,
      onAddFileComment,
    ],
  );

  const renderAnnotation = useCallback(
    (
      annotation: LineAnnotation<unknown> | DiffLineAnnotation<unknown>,
      fileDiff: FileDiffMetadata | FileContents,
      item: CodeViewItem<unknown>,
    ) => {
      if (isSpecialMeta(annotation.metadata)) {
        const file = filesByPath.get(item.id);
        if (file === undefined) return null;
        return (
          <DiffSpecialBody
            key={`${file.path}:${reloadEpoch}`}
            file={file}
            reloadEpoch={reloadEpoch}
            loadImage={loadImage}
            onRetry={() => onRetryFile(file.path)}
          />
        );
      }
      if (!("side" in annotation) || !("hunks" in fileDiff)) return null;
      return renderUserAnnotation?.(annotation, fileDiff, item.id) ?? null;
    },
    [filesByPath, loadImage, onRetryFile, reloadEpoch, renderUserAnnotation],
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
      itemMetrics: FILE_METRICS,
      unsafeCSS: HUNK_SEPARATOR_CSS,
      enableLineSelection,
      enableGutterUtility,
      onLineSelectionStart: (
        range: SelectedLineRange | null,
        context: { item: { id: string } },
      ) => {
        onLineSelectionStart?.(context.item.id, range);
      },
      onLineSelectionChange: (
        range: SelectedLineRange | null,
        context: { item: { id: string } },
      ) => {
        onLineSelectionChange?.(context.item.id, range);
      },
      onLineSelectionEnd: (range: SelectedLineRange | null, context: { item: { id: string } }) => {
        onLineSelectionEnd?.(context.item.id, range);
      },
      onGutterUtilityClick: (range: SelectedLineRange, context: { item: { id: string } }) => {
        onGutterUtilityClick?.(context.item.id, range);
      },
    }),
    [
      dark,
      layout,
      wrap,
      enableLineSelection,
      enableGutterUtility,
      onLineSelectionStart,
      onLineSelectionChange,
      onLineSelectionEnd,
      onGutterUtilityClick,
    ],
  );

  const topRenderGutterUtility =
    renderGutterUtility === undefined ? undefined : renderGutterUtilityProp;

  return (
    <DiffWorkerPoolProvider>
      <div className="relative min-h-0 min-w-0 flex-1">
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
          {...(selectedLines === undefined ? {} : { selectedLines })}
          {...(onSelectedLinesChange === undefined ? {} : { onSelectedLinesChange })}
        />
      </div>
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

function DiffFileHeader({
  file,
  expanded,
  reloadEpoch,
  scrollRoot,
  openLocation,
  onToggleCollapse,
  onRequestPatch,
  onNearViewportChange,
  onRetry,
  onOpenFile,
  onOpenEditor,
  onAddFileComment,
}: {
  file: DiffCodeViewFile;
  expanded: boolean;
  reloadEpoch: number;
  scrollRoot: RefObject<HTMLDivElement | null>;
  openLocation: "beside" | "current";
  onToggleCollapse: () => void;
  onRequestPatch: () => void;
  onNearViewportChange?: ((path: string, near: boolean) => void) | undefined;
  onRetry: () => void;
  onOpenFile: (options?: { alternate?: boolean | undefined }) => void;
  onOpenEditor?: (() => void) | undefined;
  onAddFileComment?: (() => void) | undefined;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const nearRef = useRef(false);
  const onNearViewportChangeRef = useRef(onNearViewportChange);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  useEffect(() => {
    onNearViewportChangeRef.current = onNearViewportChange;
  }, [onNearViewportChange]);

  useEffect(() => {
    const releaseNear = () => {
      if (!nearRef.current) return;
      nearRef.current = false;
      onNearViewportChangeRef.current?.(file.path, false);
    };
    const reportNear = (isNear: boolean) => {
      if (nearRef.current === isNear) return;
      nearRef.current = isNear;
      onNearViewportChangeRef.current?.(file.path, isNear);
      setNear(isNear);
    };
    if (!expanded) {
      releaseNear();
      // oxlint-disable-next-line react/set-state-in-effect -- a collapsed file stops observing visibility until expanded.
      setNear(false);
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
  }, [expanded, file.path, scrollRoot]);

  useEffect(() => {
    if (!expanded || !near) return;
    if (file.patch.status === "idle" || file.patchEpoch !== reloadEpoch) onRequestPatch();
  }, [expanded, near, file.patch.status, file.patchEpoch, reloadEpoch, onRequestPatch]);

  const copyPath = () => {
    void copyText(file.path, "Copied").then((outcome) => {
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
    void copyText(file.path, "Path copied").then((outcome) => {
      const failed = outcome.outcome === "refused";
      toast.add({
        title: outcome.message,
        type: failed ? "error" : "success",
        priority: failed ? "high" : "low",
        timeout: COPY_TOAST_MS,
      });
    });
  };

  const activatePath = (event: {
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
  }) => {
    const activation = activationFromMouse(event);
    if (activation === undefined) return;
    if (activation === "editor") onOpenEditor?.();
    else onOpenFile(activation === "alternate" ? { alternate: true } : undefined);
  };

  const status = statusGlyph(file.status);
  const truncated = isTruncated(file);
  const retry = file.patch.status === "error";

  return (
    <div
      ref={rootRef}
      data-diff-file-header="true"
      className="sticky top-0 z-10 flex h-8 min-w-0 items-center gap-1 border-b border-border bg-canvas ps-1 pe-1.5"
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
        onToggleCollapse();
      }}
    >
      <IconButton
        label={expanded ? "Collapse diff" : "Expand diff"}
        icon={expanded ? "collapse" : "expand"}
        size="icon-sm"
        data-diff-header-action="true"
        onClick={(event) => {
          event.stopPropagation();
          onToggleCollapse();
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
        label={`File actions for ${file.path}`}
        trigger={
          <button
            type="button"
            data-diff-header-action="true"
            className="min-w-0 shrink truncate rounded-sm text-left font-mono text-xs text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            title={file.path}
            onClick={(event) => {
              event.stopPropagation();
              activatePath(event);
            }}
            onAuxClick={(event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              event.stopPropagation();
              onOpenFile({ alternate: true });
            }}
          >
            {file.path}
          </button>
        }
      >
        <DropdownMenuItem onClick={() => onOpenFile()}>Open</DropdownMenuItem>
        <DropdownMenuItem onClick={() => onOpenFile({ alternate: true })}>
          {openLocation === "current" ? "Open to side" : "Open in this group"}
        </DropdownMenuItem>
        {onOpenEditor !== undefined && (
          <DropdownMenuItem onClick={onOpenEditor}>Open in editor</DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={copyPathWithToast}>Copy relative path</DropdownMenuItem>
      </RowMenu>
      <span className="min-w-0 flex-1" aria-hidden="true" />
      <span
        className="diff-file-header-counts shrink-0 font-mono text-xs tabular-nums"
        aria-hidden="true"
      >
        <span className="text-status-done">+{file.additions}</span>{" "}
        <span className="text-destructive">-{file.deletions}</span>
      </span>
      {onAddFileComment !== undefined && (
        <IconButton
          label="Comment on file"
          icon="comment"
          size="icon-sm"
          data-diff-header-action="true"
          onClick={(event) => {
            event.stopPropagation();
            onAddFileComment();
          }}
        />
      )}
      <IconButton
        label={copied ? "Copied" : "Copy path"}
        icon={copied ? "status-done" : "copy"}
        size="icon-sm"
        data-diff-header-action="true"
        onClick={(event) => {
          event.stopPropagation();
          copyPath();
        }}
      />
      {retry ? (
        <IconButton
          label="Retry loading diff"
          icon="rotate"
          size="icon-sm"
          data-diff-header-action="true"
          onClick={(event) => {
            event.stopPropagation();
            onRetry();
          }}
        />
      ) : truncated ? (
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
}

function DiffSpecialBody({
  file,
  reloadEpoch,
  loadImage,
  onRetry,
}: {
  file: DiffCodeViewFile;
  reloadEpoch: number;
  loadImage?: ((path: string) => Promise<{ src: string; name: string } | undefined>) | undefined;
  onRetry: () => void;
}) {
  const { patch } = file;
  if (patch.status === "idle" || patch.status === "loading") {
    return <LoadingBars />;
  }
  if (patch.status === "error") {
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
