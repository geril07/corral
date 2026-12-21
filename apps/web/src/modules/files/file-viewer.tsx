import type { CorralClient } from "@corral/client/corral-client";
import { describeError } from "@corral/client/rpc-errors";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type { FileMedia, FileScope, FileText } from "@corral/protocol/rpc";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useServerFeatures } from "../../common/hooks/use-server-features.ts";
import { copyText } from "../../common/lib/clipboard.ts";
import { openWebLink } from "../../common/lib/open-web-link.ts";
import {
  ActionLink,
  Button,
  FileSource,
  FileTypeIcon,
  Hint,
  Icon,
  IconButton,
  LinkAnchor,
  Markdown,
  MarkdownSelectionReview,
  MediaPreview,
  Spinner,
  toast,
  type FileSourceLineRange,
  type MarkdownAnchorProps,
  type MarkdownLinks,
  type MarkdownSelectionInfo,
} from "../../common/ui/index.ts";
import {
  PREVIEW_UNOWNED_HREF,
  markdownPreviewLinkPlugin,
  parsePreviewFileLinkHref,
  resolveMarkdownLink,
} from "./markdown-links.ts";
import {
  createReviewCommentId,
  extractLineSlice,
  extractSurroundingContext,
  fenceLanguageForPath,
  truncateReviewCommentExcerpt,
  truncateReviewCommentText,
} from "./review-comment-reconcile.ts";
import { ReviewFeedbackBar, type ReviewFeedbackBarProps } from "./review-feedback-bar.tsx";

/** A line to reveal once: state kept in memory, never serialized with the layout. */
export interface FileReveal {
  readonly line: number;
  readonly endLine?: number | undefined;
  readonly revealId: number | string;
}

export interface OpenFileTarget {
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly sessionId?: string | undefined;
  readonly alternate?: boolean | undefined;
  /** Opens in the reusable single-click preview slot rather than pinning a regular tab. */
  readonly preview?: boolean | undefined;
}

export interface FileReviewCommentsProps {
  readonly comments: readonly ReviewCommentRecord[];
  readonly onAdd: (record: ReviewCommentRecord) => boolean | void;
  readonly onEdit: (id: string, comment: string) => void;
  readonly onDelete: (id: string) => void;
  readonly onReconcile?: ((fileText: string, truncated?: boolean) => void) | undefined;
}

export interface FileViewerProps {
  client: CorralClient;
  scope: FileScope;
  path: string;
  /** Set when the file opens from a session whose launch directory is its scope. */
  sessionId?: string | undefined;
  reveal?: FileReveal | undefined;
  /** The tab consumed the reveal and should forget it. */
  onRevealShown?: ((revealId: FileReveal["revealId"]) => void) | undefined;
  /** Opens another workspace file (a relative Markdown preview link). */
  onOpenFile: (path: string, options?: OpenFileTarget) => void;
  onOpenEditor: (path: string) => void;
  onClose: () => void;
  /** Optional hidden-composer feedback cluster shown when the primary chat draft has review comments. */
  feedback?: ReviewFeedbackBarProps | undefined;
  /** Optional interactive Quote/Comment bindings for this file (omitted when no primary chat exists). */
  reviewComments?: FileReviewCommentsProps | undefined;
}

type ViewerBody =
  | { status: "loading" }
  | { status: "text"; file: FileText }
  | { status: "media"; media: FileMedia; src: string; name: string; size: number }
  | { status: "binary"; size: number }
  | { status: "unsupported" }
  | { status: "error"; title: string };

type MarkdownMode = "preview" | "source";

const FILE_READ_TEXT_FEATURE = "files.readText.v1";
const COPIED_MS = 1200;
const MARKDOWN_EXTENSIONS = new Set(["md", "mdx", "markdown"]);

export function isMarkdownPath(path: string): boolean {
  const basename = path.slice(path.lastIndexOf("/") + 1);
  const dot = basename.lastIndexOf(".");
  return dot > 0 && MARKDOWN_EXTENSIONS.has(basename.slice(dot + 1).toLowerCase());
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function scopeKey(scope: FileScope): string {
  return "sessionId" in scope
    ? `session:${scope.sessionId}`
    : `task:${scope.taskId}:${scope.workspaceRevision}`;
}

const FileMarkdownLinkContext = createContext<
  | {
      fromPath: string;
      onOpenFile: (path: string, options?: OpenFileTarget) => void;
      sessionId: string | undefined;
      surfaceRef: RefObject<HTMLDivElement | null>;
    }
  | undefined
>(undefined);

function FileMarkdownAnchor({ href, children }: MarkdownAnchorProps) {
  const links = useContext(FileMarkdownLinkContext);
  if (links === undefined) return <>{children}</>;
  const previewTarget = href === undefined ? undefined : parsePreviewFileLinkHref(href);
  if (previewTarget !== undefined) {
    return (
      <ActionLink
        title={previewTarget.path}
        onActivate={() =>
          links.onOpenFile(previewTarget.path, {
            ...(previewTarget.line === undefined ? {} : { line: previewTarget.line }),
            ...(previewTarget.endLine === undefined ? {} : { endLine: previewTarget.endLine }),
            ...(links.sessionId === undefined ? {} : { sessionId: links.sessionId }),
          })
        }
      >
        <span className="me-1 inline-flex align-middle">
          <FileTypeIcon path={previewTarget.path} size="chrome" />
        </span>
        {children}
      </ActionLink>
    );
  }
  if (href === PREVIEW_UNOWNED_HREF) return <>{children}</>;
  const target =
    href === undefined ? ({ kind: "none" } as const) : resolveMarkdownLink(links.fromPath, href);
  if (target.kind === "file") {
    return (
      <ActionLink
        title={target.path}
        onActivate={() =>
          links.onOpenFile(target.path, {
            ...(target.line === undefined ? {} : { line: target.line }),
            ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
            ...(links.sessionId === undefined ? {} : { sessionId: links.sessionId }),
          })
        }
      >
        <span className="me-1 inline-flex align-middle">
          <FileTypeIcon path={target.path} size="chrome" />
        </span>
        {children}
      </ActionLink>
    );
  }
  if (target.kind === "external") {
    return (
      <LinkAnchor href={target.url} title={target.url} onActivate={() => openWebLink(target.url)}>
        <span className="me-1 inline-flex align-middle">
          <Icon name="globe" size="chrome" />
        </span>
        {children}
      </LinkAnchor>
    );
  }
  if (target.kind === "fragment") {
    return (
      <ActionLink
        onActivate={() => {
          const root = links.surfaceRef.current;
          if (root === null) return;
          for (const element of root.querySelectorAll<HTMLElement>("[id]")) {
            if (element.id === target.id) {
              element.scrollIntoView({ block: "start" });
              return;
            }
          }
        }}
      >
        {children}
      </ActionLink>
    );
  }
  return <>{children}</>;
}

const MARKDOWN_ANCHOR: MarkdownLinks = { anchor: FileMarkdownAnchor };

/**
 * One in-app file tab: its compact header, the text/binary/media surface and every local edge
 * state. Reads stay behind `files.resolve`, `files.read` and `files.readText`.
 */
export function FileViewer({
  client,
  scope,
  path,
  sessionId,
  reveal,
  onRevealShown,
  onOpenFile,
  onOpenEditor,
  onClose,
  feedback,
  reviewComments,
}: FileViewerProps) {
  const scopeRef = useRef(scope);
  const reconcileRef = useRef(reviewComments?.onReconcile);
  useLayoutEffect(() => {
    scopeRef.current = scope;
    reconcileRef.current = reviewComments?.onReconcile;
  }, [reviewComments?.onReconcile, scope]);
  const currentScopeKey = scopeKey(scope);
  const serverFeatures = useServerFeatures(client);
  const canReadText = serverFeatures?.includes(FILE_READ_TEXT_FEATURE);
  const markdown = isMarkdownPath(path);
  const [body, setBody] = useState<ViewerBody>({ status: "loading" });
  const [loading, setLoading] = useState(true);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [markdownMode, setMarkdownMode] = useState<MarkdownMode>(() =>
    markdown && reveal?.line === undefined ? "preview" : "source",
  );
  const revealSource = markdown && reveal?.line !== undefined;
  const effectiveMarkdownMode: MarkdownMode = revealSource ? "source" : markdownMode;
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  const activeObjectUrl = useRef<string | undefined>(undefined);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const markdownSurfaceRef = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef<Record<MarkdownMode, number>>({ preview: 0, source: 0 });

  const replaceBody = useCallback((next: ViewerBody, nextObjectUrl?: string) => {
    const previous = activeObjectUrl.current;
    activeObjectUrl.current = nextObjectUrl;
    setBody(next);
    if (previous !== undefined && previous !== nextObjectUrl) URL.revokeObjectURL(previous);
  }, []);

  useEffect(
    () => () => {
      if (activeObjectUrl.current !== undefined) {
        URL.revokeObjectURL(activeObjectUrl.current);
        activeObjectUrl.current = undefined;
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    let awaitingCapability = false;
    // oxlint-disable-next-line react/set-state-in-effect -- mark the refresh indicator active while a reload is in flight.
    setLoading(true);
    const load = async () => {
      const activeScope = scopeRef.current;
      try {
        const { results } = await client.connection.api.files.resolve({
          scope: activeScope,
          paths: [path],
        });
        const target = results[0];
        if (cancelled) return;
        if (target?.status === "outside") {
          replaceBody({ status: "error", title: "Outside workspace" });
          return;
        }
        if (target?.status !== "ok") {
          replaceBody({ status: "error", title: "File not found" });
          return;
        }
        if (target.target.kind !== "file") {
          replaceBody({ status: "error", title: "Directory" });
          return;
        }
        if (target.target.media !== null) {
          if (!target.target.previewable) {
            replaceBody({ status: "binary", size: target.target.size });
            return;
          }
          const bytes = await client.connection.api.files.read({ scope: activeScope, path });
          if (cancelled) return;
          const nextUrl = URL.createObjectURL(
            new Blob([decodeBase64(bytes.bytes)], { type: bytes.mime }),
          );
          replaceBody(
            {
              status: "media",
              media: bytes.media,
              src: nextUrl,
              name: bytes.name,
              size: bytes.size,
            },
            nextUrl,
          );
          return;
        }
        // Capability-gated read: wait for `server.info` before invoking `files.readText`.
        if (canReadText === undefined) {
          awaitingCapability = true;
          return;
        }
        if (!canReadText) {
          replaceBody({ status: "unsupported" });
          return;
        }
        const file = await client.connection.api.files.readText({ scope: activeScope, path });
        if (cancelled) return;
        if (file.binary || file.text === null) {
          replaceBody({ status: "binary", size: file.size });
          return;
        }
        replaceBody({ status: "text", file });
        reconcileRef.current?.(file.text, file.truncated);
      } catch (error) {
        if (!cancelled) {
          replaceBody({ status: "error", title: describeError(error) || "Unable to read file" });
        }
      } finally {
        if (!cancelled && !awaitingCapability) setLoading(false);
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the scope key, capability, and refresh nonce are the reload triggers; the effect reads the latest scope from scopeRef.
  }, [canReadText, client, path, currentScopeKey, refreshNonce, replaceBody]);

  useEffect(
    () => () => {
      window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const scroller = surfaceRef.current;
    if (scroller === null) return;
    if (!markdown || effectiveMarkdownMode === "preview") {
      scroller.scrollTop = scrollPositions.current.preview;
    } else {
      scroller.scrollTop = scrollPositions.current.source;
    }
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- whether the body is loading or loaded decides when the scroller exists to restore.
  }, [body.status, effectiveMarkdownMode, markdown]);

  const refresh = useCallback(() => {
    setLoading(true);
    setRefreshNonce((nonce) => nonce + 1);
  }, []);

  const retry = useCallback(() => {
    setLoading(true);
    replaceBody({ status: "loading" });
    setRefreshNonce((nonce) => nonce + 1);
  }, [replaceBody]);

  const toggleMarkdown = useCallback(() => {
    const scroller = surfaceRef.current;
    if (scroller !== null) scrollPositions.current[effectiveMarkdownMode] = scroller.scrollTop;
    const next = effectiveMarkdownMode === "preview" ? "source" : "preview";
    setMarkdownMode(next);
    if (next === "preview" && reveal?.line !== undefined) onRevealShown?.(reveal.revealId);
  }, [effectiveMarkdownMode, onRevealShown, reveal]);

  const handleRevealShown = useCallback(
    (revealId: FileReveal["revealId"]) => {
      setMarkdownMode("source");
      onRevealShown?.(revealId);
    },
    [onRevealShown],
  );

  const copyPath = useCallback(() => {
    void copyText(path, "Copied").then((outcome) => {
      if (outcome.outcome === "refused") {
        toast.add({ title: outcome.message, type: "error", priority: "high" });
        return;
      }
      setCopied(true);
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), COPIED_MS);
    });
  }, [path]);

  const markdownLinkValue = useMemo(
    () => ({ fromPath: path, onOpenFile, sessionId, surfaceRef }),
    [onOpenFile, path, sessionId],
  );
  const markdownLinks = useMemo<MarkdownLinks>(
    () => ({
      ...MARKDOWN_ANCHOR,
      remarkPlugins: [markdownPreviewLinkPlugin(path)],
    }),
    [path],
  );

  const fileText = body.status === "text" ? (body.file.text ?? "") : "";
  const canComment = reviewComments !== undefined && body.status === "text";

  const handleQuoteLines = useCallback(
    (range: FileSourceLineRange) => {
      if (reviewComments === undefined) return false;
      const slice = extractLineSlice(fileText, range.startLine, range.endLine);
      return (
        reviewComments.onAdd({
          id: createReviewCommentId(),
          path,
          source: "file",
          scope: "selection",
          section: "File excerpt",
          comment: "",
          excerpt: slice.excerpt,
          fenceLanguage: fenceLanguageForPath(path),
          startLine: slice.startLine,
          endLine: slice.endLine,
          ...(slice.contextBefore === undefined ? {} : { contextBefore: slice.contextBefore }),
          ...(slice.contextAfter === undefined ? {} : { contextAfter: slice.contextAfter }),
        }) !== false
      );
    },
    [fileText, path, reviewComments],
  );

  const handleAddSourceComment = useCallback(
    (range: FileSourceLineRange, comment: string) => {
      if (reviewComments === undefined) return false;
      const slice = extractLineSlice(fileText, range.startLine, range.endLine);
      return (
        reviewComments.onAdd({
          id: createReviewCommentId(),
          path,
          source: "file",
          scope: "selection",
          section: "File comment",
          comment: truncateReviewCommentText(comment.trim()),
          excerpt: slice.excerpt,
          fenceLanguage: fenceLanguageForPath(path),
          startLine: slice.startLine,
          endLine: slice.endLine,
          ...(slice.contextBefore === undefined ? {} : { contextBefore: slice.contextBefore }),
          ...(slice.contextAfter === undefined ? {} : { contextAfter: slice.contextAfter }),
        }) !== false
      );
    },
    [fileText, path, reviewComments],
  );

  const handleMarkdownSelection = useCallback(
    (selection: MarkdownSelectionInfo, comment: string) => {
      if (reviewComments === undefined) return false;
      const surrounding =
        selection.startLine === undefined
          ? {}
          : extractSurroundingContext(
              fileText,
              selection.startLine,
              selection.endLine ?? selection.startLine,
            );
      return (
        reviewComments.onAdd({
          id: createReviewCommentId(),
          path,
          source: "markdown-preview",
          scope: "selection",
          section: "Markdown preview",
          comment: truncateReviewCommentText(comment.trim()),
          excerpt: truncateReviewCommentExcerpt(selection.text),
          fenceLanguage: "",
          ...(selection.startLine === undefined ? {} : { startLine: selection.startLine }),
          ...(selection.endLine === undefined ? {} : { endLine: selection.endLine }),
          ...surrounding,
        }) !== false
      );
    },
    [fileText, path, reviewComments],
  );

  const handleQuoteMarkdown = useCallback(
    (selection: MarkdownSelectionInfo) => handleMarkdownSelection(selection, ""),
    [handleMarkdownSelection],
  );

  const handleCommentMarkdown = useCallback(
    (selection: MarkdownSelectionInfo, comment: string) =>
      handleMarkdownSelection(selection, comment),
    [handleMarkdownSelection],
  );

  const showText = body.status === "text";
  const markdownPreview = markdown && effectiveMarkdownMode === "preview";
  const showWrap = showText && !markdownPreview;

  let content: ReactNode;
  if (body.status === "loading") {
    content = (
      <div className="file-viewer-state" role="status" aria-label="Loading file">
        <Spinner />
      </div>
    );
  } else if (body.status === "error") {
    content = (
      <div className="file-viewer-state" role="alert">
        <span className="file-viewer-state-title">{body.title}</span>
        <span className="file-viewer-state-path">{path}</span>
        <div className="file-viewer-state-actions">
          <Button variant="outline" size="xs" onClick={retry}>
            Retry
          </Button>
          <Button variant="outline" size="xs" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    );
  } else if (body.status === "unsupported") {
    content = (
      <div className="file-viewer-state" role="status">
        <span className="file-viewer-state-title">Text preview unavailable</span>
        <span className="file-viewer-state-path">{path}</span>
        <Button variant="outline" size="xs" onClick={() => onOpenEditor(path)}>
          Open in editor
        </Button>
      </div>
    );
  } else if (body.status === "binary") {
    content = (
      <div className="file-viewer-state">
        <span className="file-viewer-state-title">Binary file</span>
        <span className="file-viewer-state-path">{formatBytes(body.size)}</span>
        <Button variant="outline" size="xs" onClick={() => onOpenEditor(path)}>
          Open in editor
        </Button>
      </div>
    );
  } else if (body.status === "media") {
    content = (
      <div className="file-viewer-state">
        <MediaPreview
          media={{ kind: body.media, src: body.src, name: body.name }}
          onError={() => replaceBody({ status: "binary", size: body.size })}
        />
      </div>
    );
  } else if (markdownPreview) {
    content = (
      <div className="file-viewer-surface" ref={surfaceRef}>
        <div className="file-viewer-markdown" ref={markdownSurfaceRef}>
          <FileMarkdownLinkContext value={markdownLinkValue}>
            <Markdown
              text={body.file.text ?? ""}
              streaming={false}
              links={markdownLinks}
              sourceLines
            />
          </FileMarkdownLinkContext>
        </div>
        <MarkdownSelectionReview
          scope={markdownSurfaceRef}
          scrollContainer={surfaceRef}
          enabled={canComment}
          onQuote={handleQuoteMarkdown}
          onComment={handleCommentMarkdown}
        />
      </div>
    );
  } else {
    content = (
      <div className="file-viewer-surface" ref={surfaceRef}>
        <FileSource
          path={path}
          text={body.file.text ?? ""}
          wrap={wrap}
          reveal={reveal}
          onRevealed={handleRevealShown}
          scrollContainer={surfaceRef}
          canComment={canComment}
          comments={reviewComments?.comments}
          onQuoteLines={handleQuoteLines}
          onAddComment={handleAddSourceComment}
          onEditComment={reviewComments?.onEdit}
          onDeleteComment={reviewComments?.onDelete}
        />
      </div>
    );
  }

  return (
    <div className="file-viewer">
      <div className="file-viewer-header">
        <div className="file-viewer-path">
          <FileTypeIcon path={path} size="chrome" />
          <Hint content={path}>
            <span className="file-viewer-path-label">{path}</span>
          </Hint>
        </div>
        <div className="file-viewer-actions">
          {markdown && showText && (
            <IconButton
              label={
                effectiveMarkdownMode === "preview"
                  ? "Show markdown source"
                  : "Show rendered markdown"
              }
              icon={effectiveMarkdownMode === "preview" ? "code" : "read"}
              size="icon-sm"
              onClick={toggleMarkdown}
            />
          )}
          {showWrap && (
            <IconButton
              label={wrap ? "Disable word wrap" : "Enable word wrap"}
              icon="wrap"
              size="icon-sm"
              variant={wrap ? "secondary" : "ghost"}
              aria-pressed={wrap}
              onClick={() => setWrap((current) => !current)}
            />
          )}
          <IconButton
            label={copied ? "Copied" : "Copy path"}
            icon={copied ? "status-done" : "copy"}
            size="icon-sm"
            onClick={copyPath}
          />
          <IconButton
            label="Refresh file"
            icon="refresh"
            size="icon-sm"
            spin={loading}
            onClick={refresh}
          />
          <IconButton
            label="Open in editor"
            icon="external"
            size="icon-sm"
            onClick={() => onOpenEditor(path)}
          />
          {feedback !== undefined && <ReviewFeedbackBar {...feedback} />}
        </div>
      </div>
      {showText && body.file.truncated && (
        <div className="file-viewer-banner" role="status">
          <span>Preview limited to the first 1 MB ({formatBytes(body.file.size)}).</span>
          <Button variant="ghost" size="xs" onClick={() => onOpenEditor(path)}>
            Open in editor
          </Button>
        </div>
      )}
      {content}
    </div>
  );
}
