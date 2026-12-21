import { useChatFeedback } from "./chat-feedback.tsx";
import { procedureMissing } from "@corral/client/rpc-errors";
import { externalUrl } from "@corral/protocol/external-url";
import type { FileBytes, FileResolution, FileTarget } from "@corral/protocol/rpc";
import {
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { labelPathsByBasename } from "../../common/lib/file-labels.ts";
import { type LinkActivation } from "../../common/lib/link-activation.ts";
import { openWebLink } from "../../common/lib/open-web-link.ts";
import {
  ActionLink,
  Button,
  ContextChip,
  ContextChipLabel,
  ContextChipSuffix,
  DropdownMenuItem,
  FileTypeIcon,
  Hint,
  Icon,
  LinkAnchor,
  MediaPreview,
  RowMenu,
  type MarkdownLinks,
} from "../../common/ui/index.ts";
import {
  candidateBatches,
  linkTargetCandidates,
  localLinkPlugin,
  parseFileLinkHref,
  parsePathToken,
  pathCandidates,
  pathTargetOf,
  type LocalTarget,
} from "./local-links.ts";

export interface ChatFileOpenOptions {
  readonly line?: number | undefined;
  readonly endLine?: number | undefined;
  readonly alternate?: boolean | undefined;
}

/**
 * What the chat lane may ask of the server for a local link (`files.*`): resolve candidates, read
 * a previewable file's bytes, open a workspace file in an in-app tab or the editor, and copy its
 * relative path. The workspace builds it, so this module stays free of the connection.
 */
export interface ChatFiles {
  resolve(paths: readonly string[]): Promise<FileResolution[]>;
  read(path: string): Promise<FileBytes>;
  /** Opens or focuses an in-app `file` tab; isolated fixtures may omit it. */
  openFile?: ((path: string, options?: ChatFileOpenOptions) => void) | undefined;
  /** Opens a file in the user's editor. */
  open(path: string, line?: number, column?: number): Promise<void>;
  /** Copies a workspace-relative path and confirms through the shell's toast. */
  copyPath?: ((path: string) => void) | undefined;
  /** Device-local default group for file tabs; absent falls back to beside. */
  openLocation?: "beside" | "current" | undefined;
  /** Changed file paths in the task's current diff, for the Open diff menu item. */
  changedPaths?: ReadonlySet<string> | undefined;
  /** Opens or focuses the task's Diff tab at this file. */
  openDiff?: ((path: string) => void) | undefined;
}

interface LocalLinksState {
  known: ReadonlyMap<string, FileTarget>;
  /**
   * The server answered `files.*` with oRPC's own "no such procedure": a daemon from before this
   * change on the same protocol. The lane says so once and stops asking.
   */
  unsupported: boolean;
  /**
   * Paths the server answered `outside` for. `files.resolve` reports them per candidate instead of
   * refusing the call, so the lane can say why that text is not a link.
   */
  outside: ReadonlySet<string>;
  openLocation: "beside" | "current";
  /** Opens a resolved file in an in-app tab, or in the alternate group. */
  openFile(target: LocalTarget, alternate: boolean): void;
  /** Opens a resolved file in the user's external editor. */
  openEditor(target: LocalTarget): void;
  /** Copies the canonical workspace-relative path. */
  copyPath(path: string): void;
  /** A `blob:` URL of a previewable file's bytes, cached for the life of the lane. */
  media(path: string): Promise<string>;
  /** Changed paths in the task's current diff. */
  changedPaths: ReadonlySet<string> | undefined;
  /** Opens or focuses the task's Diff tab at a changed file. */
  openDiff: ((path: string) => void) | undefined;
}

const LocalLinksContext = createContext<LocalLinksState | undefined>(undefined);
const MessageFileLabelsContext = createContext<ReadonlyMap<string, string> | undefined>(undefined);

/**
 * Resolves and renders the workspace paths an agent's text names: candidates come from detection,
 * existence from the server (`files.resolve`), so a false positive such as `src/foo` stays text
 * instead of becoming a dead link. Resolution is once per new candidate, not per delta.
 */
export function LocalLinks({
  files,
  texts,
  extraPaths,
  children,
}: {
  files: ChatFiles;
  /** The Message texts currently rendered; only new candidates trigger a lookup. */
  texts: readonly string[];
  /** Explicit already-decoded paths (e.g. user-message `[basename](path)` tokens). */
  extraPaths?: readonly string[] | undefined;
  children: ReactNode;
}) {
  const [known, setKnown] = useState<ReadonlyMap<string, FileTarget>>(() => new Map());
  const [outside, setOutside] = useState<ReadonlySet<string>>(() => new Set());
  const [unsupported, setUnsupported] = useState(false);
  const report = useChatFeedback();
  /**
   * True once the server said it has no `files.*`: every later ask would fail the same way, so the
   * ref stops them before the state that renders the sentence has committed.
   */
  const noFileApi = useRef(false);
  /** Paths already asked about, whether they resolved or not: one ask per path, not per delta. */
  const requested = useRef(new Set<string>());
  /** Paths in a call that has not settled yet, so a streaming delta cannot ask twice. */
  const inFlight = useRef(new Set<string>());
  /** False once the lane closes; a late answer must not set state on a gone component. */
  const mounted = useRef(true);
  const objectUrls = useRef(new Map<string, string>());
  // Bare tokens and the destinations of explicit links both name files a message may want.
  const candidates = useMemo(
    () => [
      ...texts.flatMap((text) => [...pathCandidates(text), ...linkTargetCandidates(text)]),
      ...(extraPaths ?? []),
    ],
    [texts, extraPaths],
  );

  useEffect(() => {
    if (noFileApi.current) return;
    const pending = [...new Set(candidates)].filter(
      (path) => !requested.current.has(path) && !inFlight.current.has(path),
    );
    if (pending.length === 0) return;
    for (const path of pending) inFlight.current.add(path);
    Promise.all(candidateBatches(pending).map((batch) => files.resolve(batch)))
      .then((pages) => {
        const results = pages.flat();
        const found = results.flatMap((result) => (result.status === "ok" ? [result.target] : []));
        const refused = results.flatMap((result) =>
          result.status === "outside" ? [result.requested] : [],
        );
        if (!mounted.current) return;
        if (found.length > 0) {
          setKnown((current) => {
            const next = new Map(current);
            for (const file of found) next.set(file.requested, file);
            return next;
          });
        }
        if (refused.length > 0) {
          setOutside((current) => new Set([...current, ...refused]));
        }
      })
      // A refused lookup leaves the text plain. The paths count as asked either way, so a message
      // that keeps streaming does not retry the same batch on every delta.
      .catch((error: unknown) => {
        if (!procedureMissing(error)) return;
        noFileApi.current = true;
        if (mounted.current) setUnsupported(true);
      })
      .finally(() => {
        for (const path of pending) {
          inFlight.current.delete(path);
          requested.current.add(path);
        }
      });
  }, [candidates, files]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The object URLs belong to this lane; a closed chat view releases them.
  useEffect(() => {
    const urls = objectUrls.current;
    return () => {
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const openFile = useCallback(
    (target: LocalTarget, alternate: boolean) => {
      if (files.openFile === undefined) return;
      try {
        files.openFile(target.path, {
          ...(target.line === undefined ? {} : { line: target.line }),
          ...(target.endLine === undefined ? {} : { endLine: target.endLine }),
          ...(alternate ? { alternate: true } : {}),
        });
      } catch (error) {
        report("open file", error, `open:${target.path}`, target.path);
      }
    },
    [files, report],
  );

  const openEditor = useCallback(
    (target: LocalTarget) => {
      files.open(target.path, target.line, target.column).catch((error: unknown) => {
        if (procedureMissing(error)) {
          noFileApi.current = true;
          setUnsupported(true);
          return;
        }
        report("open file", error, `open:${target.path}`, target.path);
      });
    },
    [files, report],
  );

  const copyPath = useCallback(
    (path: string) => {
      files.copyPath?.(path);
    },
    [files],
  );

  const media = useCallback(
    (path: string) => {
      const cached = objectUrls.current.get(path);
      if (cached !== undefined) return Promise.resolve(cached);
      return files.read(path).then((bytes) => {
        const url = URL.createObjectURL(
          new Blob([decodeBase64(bytes.bytes)], { type: bytes.mime }),
        );
        objectUrls.current.set(path, url);
        return url;
      });
    },
    [files],
  );

  const openLocation = files.openLocation ?? "beside";
  const value = useMemo<LocalLinksState>(
    () => ({
      known,
      outside,
      unsupported,
      openLocation,
      openFile,
      openEditor,
      copyPath,
      media,
      changedPaths: files.changedPaths,
      openDiff: files.openDiff,
    }),
    [
      known,
      outside,
      unsupported,
      openLocation,
      openFile,
      openEditor,
      copyPath,
      media,
      files.changedPaths,
      files.openDiff,
    ],
  );
  return <LocalLinksContext value={value}>{children}</LocalLinksContext>;
}

/** Resolves the labels of the workspace files a single message links to. */
export function FileLinkLabelsProvider({
  paths,
  children,
}: {
  paths: readonly string[];
  children: ReactNode;
}) {
  const links = useLocalLinks();
  const known = links?.known;
  const labels = useMemo(() => {
    const resolved = new Set<string>();
    for (const path of paths) {
      const file = known?.get(path);
      if (file?.kind === "file") resolved.add(file.path);
    }
    return labelPathsByBasename([...resolved].map((path) => ({ id: path, path })));
  }, [known, paths]);
  return <MessageFileLabelsContext value={labels}>{children}</MessageFileLabelsContext>;
}

/** The lane's link state, or `undefined` outside a chat lane (Markdown then renders plain links). */
export function useLocalLinks(): LocalLinksState | undefined {
  return useContext(LocalLinksContext);
}

/**
 * One muted line when the server has no `files.*` at all: an older daemon on the same protocol
 * answers oRPC's own "no procedure matched", and every path stays the plain text it already is.
 */
export function LocalLinksUnavailable() {
  const links = useLocalLinks();
  if (links?.unsupported !== true) return null;
  return (
    <p className="m-0 text-xs text-muted-foreground" role="note">
      This server does not offer file links; restart it after upgrading Corral.
    </p>
  );
}

/**
 * The `remarkPlugins`/`components` pair the kit's Markdown takes for this lane. One constant: the
 * tree transform depends only on the text, and the anchor reads the resolved targets from context,
 * so a resolution that arrives late re-renders the link without re-parsing the Markdown.
 */
const MARKDOWN_LINKS: MarkdownLinks = {
  remarkPlugins: [localLinkPlugin],
  anchor: LocalLinkAnchor,
};

export function useMarkdownLinks(): MarkdownLinks {
  return MARKDOWN_LINKS;
}

function basenameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

function stripDotSlash(path: string): string {
  return path.startsWith("./") ? path.slice(2) : path;
}

function positionLabel(target: LocalTarget): string | undefined {
  if (target.line === undefined) return undefined;
  if (target.endLine !== undefined && target.endLine > target.line) {
    return `L${target.line}–${target.endLine}`;
  }
  if (target.column !== undefined) return `L${target.line}:${target.column}`;
  return `L${target.line}`;
}

function targetTooltip(path: string, target: LocalTarget): string {
  if (target.line === undefined) return path;
  if (target.endLine !== undefined && target.endLine > target.line) {
    return `${path}:${target.line}-${target.endLine}`;
  }
  if (target.column !== undefined) return `${path}:${target.line}:${target.column}`;
  return `${path}:${target.line}`;
}

function childrenText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(childrenText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return childrenText(node.props.children);
  return "";
}

/** Whether a Markdown link's visible label is the path itself rather than custom prose. */
function isPathShapedLabel(children: ReactNode, target: LocalTarget): boolean {
  const text = childrenText(children).trim();
  if (text === "") return false;
  const expected = stripDotSlash(target.path);
  if (stripDotSlash(text) === expected) return true;
  const parsed = parsePathToken(text);
  if (parsed !== undefined) {
    const parsedPath = stripDotSlash(parsed.path);
    if (parsedPath === expected || parsedPath === basenameOf(expected)) return true;
  }
  return text === basenameOf(expected);
}

/**
 * A resolved workspace file inside a message: path-shaped marks and inline-code paths become a
 * compact chip (`index.ts · L12–20`), while custom prose labels keep link styling with an icon.
 * Both carry Scheme X's click modifiers and context menu.
 */
export function ResolvedFileLink({
  file,
  target,
  variant,
  children,
}: {
  file: FileTarget;
  target: LocalTarget;
  variant: "chip" | "prose";
  children?: ReactNode;
}) {
  const links = useLocalLinks();
  const labels = useContext(MessageFileLabelsContext);
  if (links === undefined) return <>{children}</>;
  const canonical: LocalTarget = { ...target, path: file.path };
  const label = labels?.get(file.path) ?? file.name ?? basenameOf(file.path);
  const suffix = positionLabel(canonical);
  const tooltip = targetTooltip(file.path, canonical);
  const activate = (activation: LinkActivation) => {
    if (activation === "editor") links.openEditor(canonical);
    else links.openFile(canonical, activation === "alternate");
  };
  const body =
    variant === "chip" ? (
      <Hint content={tooltip}>
        <ContextChip kind="file" onActivate={activate}>
          <FileTypeIcon path={file.path} size="inline" />
          <ContextChipLabel>
            {label}
            {suffix !== undefined && <ContextChipSuffix> · {suffix}</ContextChipSuffix>}
          </ContextChipLabel>
        </ContextChip>
      </Hint>
    ) : (
      <ActionLink title={tooltip} onActivate={activate}>
        <span className="me-1 inline-flex align-middle">
          <FileTypeIcon path={file.path} size="chrome" />
        </span>
        {children}
      </ActionLink>
    );
  return (
    <RowMenu
      label={`File actions for ${file.path}`}
      trigger={<span className="inline-flex min-w-0 max-w-full align-baseline">{body}</span>}
    >
      <DropdownMenuItem onClick={() => links.openFile(canonical, false)}>Open</DropdownMenuItem>
      <DropdownMenuItem onClick={() => links.openFile(canonical, true)}>
        {links.openLocation === "current" ? "Open to side" : "Open in this group"}
      </DropdownMenuItem>
      {links.openDiff !== undefined && links.changedPaths?.has(file.path) === true && (
        <DropdownMenuItem onClick={() => links.openDiff?.(file.path)}>Open diff</DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={() => links.openEditor(canonical)}>
        Open in editor
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => links.copyPath(file.path)}>
        Copy relative path
      </DropdownMenuItem>
    </RowMenu>
  );
}

/**
 * Every anchor the lane's Markdown renders. A local file link opens the in-app viewer with the
 * position the message named; media is previewed inline instead; an ordinary web link goes to the
 * OS browser in the desktop app and to a new tab in a browser, never into this window
 * (`docs/architecture.md`, **Local trust boundary**).
 *
 * **Nothing else is a link.** A destination the lane does not own — `mailto:`, an app route, an
 * unknown scheme, a path it cannot place — renders as the label's text, because a chat message
 * must not be able to navigate the access-token-bearing window. A path the server reports outside the
 * workspace says so in place, without offering anything to click.
 */
function LocalLinkAnchor({ href, children }: { href?: string | undefined; children?: ReactNode }) {
  const links = useLocalLinks();
  // A file token from the transform, or a destination it could not rewrite (a definition a raw
  // plugin produced, an older tree): both mean "this is a path".
  const target = href === undefined ? undefined : (parseFileLinkHref(href) ?? pathTargetOf(href));
  if (target !== undefined) {
    const file = links?.known.get(target.path);
    if (links !== undefined && file !== undefined) {
      if (file.media !== null) return <FileMedia file={file} target={target} />;
      if (file.kind === "directory") {
        return (
          <Hint content={file.path}>
            <span className="inline-flex items-center gap-1 align-middle font-medium text-primary-text">
              <Icon name="folder" size="chrome" />
              {children}
            </span>
          </Hint>
        );
      }
      return (
        <ResolvedFileLink
          file={file}
          target={target}
          variant={isPathShapedLabel(children, target) ? "chip" : "prose"}
        >
          {children}
        </ResolvedFileLink>
      );
    }
    if (links?.outside.has(target.path) === true) {
      return (
        <Hint content={`${target.path} is outside this task's workspace`}>
          <span className="wrap-anywhere">
            {children}
            <span className="ml-1 text-xs text-muted-foreground" role="note">
              outside the workspace
            </span>
          </span>
        </Hint>
      );
    }
    // Not a file of this workspace (a false positive, or not resolved yet): plain text.
    return <>{children}</>;
  }
  const url = href === undefined ? undefined : externalUrl(href);
  if (url !== undefined) {
    return (
      <LinkAnchor href={url} title={url} onActivate={() => openWebLink(url)}>
        <span className="me-1 inline-flex align-middle">
          <Icon name="globe" size="chrome" />
        </span>
        {children}
      </LinkAnchor>
    );
  }
  return <>{children}</>;
}

/**
 * An ordinary web link leaves the access-token-bearing window: the desktop shell hands it to the OS
 * browser, a plain browser opens a tab. The URL is re-checked here because detection is just text.
 */
export { openWebLink } from "../../common/lib/open-web-link.ts";

/**
 * An image or video the message pointed at. Bytes come over RPC (`files.read`) and become a
 * `blob:` URL. Every way this can fail — past the bound, a refused read, bytes that do not decode
 * — ends as **one row with the editor**, never a broken frame or a stuck "Loading" line.
 */
function FileMedia({ file, target }: { file: FileTarget; target: LocalTarget }) {
  const links = useLocalLinks();
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);
  const loadable = file.previewable && file.media !== null;

  useEffect(() => {
    if (!loadable || links === undefined) return undefined;
    let live = true;
    links
      .media(file.path)
      .then((url) => {
        if (live) setSrc(url);
      })
      // A refused read is this row's problem, not the lane's: the row keeps its Open button.
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [loadable, links, file.path]);

  if (file.media === null) return null;
  if (!loadable) {
    return (
      <FileRow
        file={file}
        note={`Too large to preview · ${formatBytes(file.size)}`}
        onOpen={() => links?.openEditor({ ...target, path: file.path })}
      />
    );
  }
  if (failed) {
    return (
      <FileRow
        file={file}
        note={`Preview unavailable · ${formatBytes(file.size)}`}
        onOpen={() => links?.openEditor({ ...target, path: file.path })}
      />
    );
  }
  return (
    <span className="inline-flex w-full max-w-full flex-col gap-1">
      {src === undefined ? (
        // The max height a preview can take (`max-h-64`), held while the bytes travel: a row that
        // grows from 28 px to a screenshot's height would move everything the user is reading.
        <span
          className="flex min-h-64 w-full max-w-full items-center justify-center rounded-md border border-border bg-muted/20 text-xs text-muted-foreground"
          role="status"
        >
          Loading preview… · {formatBytes(file.size)}
        </span>
      ) : (
        <MediaPreview
          media={{ kind: file.media, src, name: file.name }}
          onError={() => setFailed(true)}
        />
      )}
      <span className="text-xs text-muted-foreground">{file.path}</span>
    </span>
  );
}

/** One row for a file that is not previewed inline: name, size, the reason and the editor. */
function FileRow({ file, note, onOpen }: { file: FileTarget; note: string; onOpen: () => void }) {
  return (
    <span className="my-1 flex max-w-full items-center gap-2 rounded-md border border-border px-2 py-1 align-middle">
      <FileTypeIcon path={file.path} size="row" />
      <Hint content={file.path}>
        <span className="truncate font-mono text-xs">{file.path}</span>
      </Hint>
      <span className="truncate text-xs text-muted-foreground">{note}</span>
      <Button
        variant="ghost"
        size="xs"
        aria-label={`Open ${file.path} in the editor`}
        onClick={onOpen}
      >
        Open
      </Button>
    </span>
  );
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
