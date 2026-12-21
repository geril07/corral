import type { CorralClient } from "@corral/client/corral-client";
import { describeError } from "@corral/client/rpc-errors";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type {
  ChangeDiff,
  ChangeFile,
  ChangesCompare,
  ChangesRefsOutput,
  Task,
  TaskChanges,
} from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useServerFeatures } from "../../common/hooks/use-server-features.ts";
import { copyText } from "../../common/lib/clipboard.ts";
import { DEVICE_GLOBAL_KEYS } from "../../common/storage-keys.ts";
import {
  Button,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxSearch,
  DiffCodeView,
  DropdownMenu,
  DropdownMenuButton,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuItem,
  FileTree,
  Hint,
  Icon,
  IconButton,
  SegmentedControl,
  SegmentedOption,
  VisualResizeHandle,
  parseDiffPatch,
  toast,
  type CodeViewLineSelection,
  type DiffCodeViewFile,
  type DiffCodeViewHandle,
  type DiffCodeViewPatch,
  type DiffHoveredLine,
  type DiffLineAnnotation,
  type DiffLineRange,
  type DiffReviewCommentSide,
  type FileTreeEntry,
  type SelectedLineRange,
} from "../../common/ui/index.ts";
import {
  ReviewFeedbackBar,
  createReviewCommentId,
  truncateReviewCommentContext,
  truncateReviewCommentExcerpt,
  truncateReviewCommentText,
  type OpenFileTarget,
  type ReviewFeedbackBarProps,
} from "../files/index.ts";
import {
  PATCH_BATCH_SIZE,
  createConcurrencyLimiter,
  initialExpandedPaths,
  scopeKeyFor,
  shouldAutoCollapse,
} from "./changes-model.ts";
import {
  extractDiffExcerpt,
  reconcileDiffCommentsForFile,
  reconcileDiffCommentsForSnapshot,
  type DiffExcerptResult,
} from "./diff-comment-reconcile.ts";
import { ParsedPatchCache, patchTextBytes } from "./patch-cache.ts";

const CHANGES_COMPARE_FEATURE = "changes.compare.v1";
const CHANGES_REFS_FEATURE = "changes.refs.v1";
const TRUNCATED_FILE_LIMIT = 500;
const DEFAULT_TREE_WIDTH = 220;
const TREE_WIDTH_MIN = 160;
const TREE_WIDTH_MAX = 360;
const COPY_TOAST_MS = 3000;
const IDLE_PATCH: DiffCodeViewPatch = { status: "idle" };
const EMPTY_FILES: readonly ChangeFile[] = [];
const EMPTY_REVIEW_COMMENTS: readonly ReviewCommentRecord[] = [];

export interface DiffReveal {
  readonly path: string;
  readonly revealId: number | string;
}

export interface DiffViewerProps {
  client: CorralClient;
  task: Task;
  openLocation: "beside" | "current";
  onOpenFile: (path: string, options?: OpenFileTarget) => void;
  onOpenEditor: (path: string) => void;
  feedback?: ReviewFeedbackBarProps | undefined;
  reveal?: DiffReveal | undefined;
  onRevealShown?: ((revealId: DiffReveal["revealId"]) => void) | undefined;
  onComparisonSummary?: ((summary: string) => void) | undefined;
  reviewComments?: readonly ReviewCommentRecord[] | undefined;
  canComment?: boolean | undefined;
  onAddReviewComment?: ((record: ReviewCommentRecord) => boolean | void) | undefined;
  onUpdateReviewComment?: ((id: string, comment: string) => void) | undefined;
  onDeleteReviewComment?: ((id: string) => void) | undefined;
  onReconcileDiffComments?: ((updates: readonly ReviewCommentRecord[]) => void) | undefined;
  annotations?: ((path: string) => readonly DiffLineAnnotation<unknown>[] | undefined) | undefined;
  annotationRevision?: number | undefined;
  enableLineSelection?: boolean | undefined;
  enableGutterUtility?: boolean | undefined;
  selectedLines?: CodeViewLineSelection | null | undefined;
  onSelectedLinesChange?: ((selection: CodeViewLineSelection | null) => void) | undefined;
  onLineSelectionStart?: ((path: string, range: SelectedLineRange | null) => void) | undefined;
  onLineSelectionChange?: ((path: string, range: SelectedLineRange | null) => void) | undefined;
  onLineSelectionEnd?: ((path: string, range: SelectedLineRange | null) => void) | undefined;
  onGutterUtilityClick?: ((path: string, range: SelectedLineRange) => void) | undefined;
  renderGutterUtility?:
    | ((path: string, getHoveredLine: () => DiffHoveredLine | undefined) => ReactNode)
    | undefined;
}

type CompareMode = "uncommitted" | "branch" | "refs";

const MODE_LABELS: Readonly<Record<CompareMode, string>> = {
  uncommitted: "Uncommitted",
  branch: "Branch",
  refs: "Compare branches",
};

function readSetting(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSetting(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // A device preference that cannot be kept must not break the viewer.
  }
}

function clampTreeWidth(width: number): number {
  return Math.max(TREE_WIDTH_MIN, Math.min(TREE_WIDTH_MAX, Math.round(width)));
}

function copyPathWithToast(path: string): void {
  void copyText(path, "Path copied").then((outcome) => {
    const failed = outcome.outcome === "refused";
    toast.add({
      title: outcome.message,
      type: failed ? "error" : "success",
      priority: failed ? "high" : "low",
      timeout: COPY_TOAST_MS,
    });
  });
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

interface PatchEntry {
  readonly state: DiffCodeViewPatch;
  readonly epoch: number;
  readonly version: number;
  readonly scopeKey: string;
}

interface CollapseState {
  readonly scopeKey: string;
  readonly expanded: ReadonlySet<string>;
  readonly known: ReadonlySet<string>;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function defaultExpandedFor(
  files: readonly {
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
  }[],
): ReadonlySet<string> {
  return initialExpandedPaths(files);
}

function summaryFor(
  mode: CompareMode,
  baseRef: string | undefined,
  headRef: string | undefined,
  refs: ChangesRefsOutput | undefined,
  snapshot: TaskChanges | undefined,
): string {
  if (mode === "uncommitted") return "Uncommitted";
  if (mode === "refs") {
    if (baseRef !== undefined && baseRef !== "" && headRef !== undefined && headRef !== "") {
      return `${baseRef} → ${headRef}`;
    }
    return "Compare branches";
  }
  const base = baseRef ?? refs?.defaultBase ?? snapshot?.base.label;
  if (base === undefined || base === "" || base === "unreadable") return "Branch";
  return `Branch vs ${base}`;
}

export function DiffViewer({
  client,
  task,
  openLocation,
  onOpenFile,
  onOpenEditor,
  feedback,
  reveal,
  onRevealShown,
  onComparisonSummary,
  reviewComments,
  canComment = false,
  onAddReviewComment,
  onUpdateReviewComment,
  onDeleteReviewComment,
  onReconcileDiffComments,
  annotations,
  annotationRevision,
  enableLineSelection,
  enableGutterUtility,
  selectedLines,
  onSelectedLinesChange,
  onLineSelectionStart,
  onLineSelectionChange,
  onLineSelectionEnd,
  onGutterUtilityClick,
  renderGutterUtility,
}: DiffViewerProps) {
  const scratch = task.projectId === null;
  const serverFeatures = useServerFeatures(client);
  const featuresResolved = serverFeatures !== undefined;
  const compareEnabled = serverFeatures?.includes(CHANGES_COMPARE_FEATURE) === true;
  const refsEnabled = serverFeatures?.includes(CHANGES_REFS_FEATURE) === true;
  const watchState = useSyncExternalStore(client.changes.subscribe, client.changes.getSnapshot);
  const watched = watchState.byTask.get(task.id);
  const watchedRef = useRef<TaskChanges | undefined>(watched);

  const [mode, setMode] = useState<CompareMode>("branch");
  const [baseRef, setBaseRef] = useState<string | undefined>(undefined);
  const [headRef, setHeadRef] = useState<string | undefined>(undefined);
  const [refs, setRefs] = useState<ChangesRefsOutput | undefined>(undefined);
  const [refsStatus, setRefsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [refsError, setRefsError] = useState<string | undefined>(undefined);
  const [refsNonce, setRefsNonce] = useState(0);

  const [layout, setLayout] = useState<"unified" | "split">(() =>
    readSetting(DEVICE_GLOBAL_KEYS.diffLayout) === "split" ? "split" : "unified",
  );
  const [wrap, setWrap] = useState(() => readSetting(DEVICE_GLOBAL_KEYS.diffLineWrap) === "true");
  const [showTree, setShowTree] = useState(
    () => readSetting(DEVICE_GLOBAL_KEYS.diffFileTree) !== "false",
  );
  const [treeWidth, setTreeWidth] = useState(() => {
    const stored = Number(readSetting(DEVICE_GLOBAL_KEYS.diffTreeWidth));
    return Number.isFinite(stored) && stored > 0 ? clampTreeWidth(stored) : DEFAULT_TREE_WIDTH;
  });
  const treeSidebarRef = useRef<HTMLElement>(null);

  const [customSnapshot, setCustomSnapshot] = useState<TaskChanges | undefined>(undefined);
  const [customSnapshotScope, setCustomSnapshotScope] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [patches, setPatches] = useState<ReadonlyMap<string, PatchEntry>>(() => new Map());
  const [collapseState, setCollapseState] = useState<CollapseState | undefined>(undefined);
  const [selectedPath, setSelectedPath] = useState<string | undefined>(undefined);
  const [pendingScrollPath, setPendingScrollPath] = useState<string | undefined>(undefined);

  const compare = useMemo<ChangesCompare | undefined>(() => {
    if (!compareEnabled) return undefined;
    if (mode === "uncommitted") return { kind: "uncommitted" };
    if (mode === "branch") {
      return baseRef === undefined ? { kind: "branch" } : { kind: "branch", baseRef };
    }
    if (baseRef === undefined || headRef === undefined) return undefined;
    return { kind: "refs", baseRef, headRef };
  }, [compareEnabled, mode, baseRef, headRef]);
  const defaultComparison = !compareEnabled;
  const refsPending = compareEnabled && mode === "refs" && compare === undefined;
  const snapshot = defaultComparison ? watched : refsPending ? undefined : customSnapshot;
  const files = snapshot?.files ?? EMPTY_FILES;
  const scopeKey = scopeKeyFor(task.id, task.workspaceRevision, compare);
  const summary = summaryFor(mode, baseRef, headRef, refs, snapshot);

  const codeViewRef = useRef<DiffCodeViewHandle>(null);
  const generationRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const patchCacheRef = useRef<ParsedPatchCache>(new ParsedPatchCache(scopeKey));
  const nearViewportPathsRef = useRef(new Set<string>());
  const patchRequestsRef = useRef(
    new Map<string, { token: number; epoch: number; active: boolean }>(),
  );
  const patchVersionRef = useRef(0);
  const patchesRef = useRef(patches);
  const reloadEpochRef = useRef(reloadEpoch);
  const snapshotRef = useRef<TaskChanges | undefined>(snapshot);
  const summaryRef = useRef(summary);
  const loadingRef = useRef(loading);
  const modeRef = useRef(mode);
  const requestContextRef = useRef({
    taskId: task.id,
    taskWorkspaceRevision: task.workspaceRevision,
    compare,
    scopeKey,
    refsPending,
    featuresResolved,
  });
  const imageUrlsRef = useRef(new Map<string, string>());
  const lastWatchRef = useRef<{ taskId: string; snapshot: TaskChanges | undefined } | undefined>(
    undefined,
  );
  const handledRevealRef = useRef<{ revealId: string | number; scopeKey: string } | undefined>(
    undefined,
  );
  const limiter = useMemo(() => createConcurrencyLimiter(PATCH_BATCH_SIZE), []);

  useLayoutEffect(() => {
    watchedRef.current = watched;
    patchesRef.current = patches;
    reloadEpochRef.current = reloadEpoch;
    snapshotRef.current = snapshot;
    summaryRef.current = summary;
    loadingRef.current = loading;
    modeRef.current = mode;
    requestContextRef.current = {
      taskId: task.id,
      taskWorkspaceRevision: task.workspaceRevision,
      compare,
      scopeKey,
      refsPending,
      featuresResolved,
    };
  }, [
    watched,
    patches,
    reloadEpoch,
    snapshot,
    summary,
    loading,
    mode,
    task.id,
    task.workspaceRevision,
    compare,
    scopeKey,
    refsPending,
    featuresResolved,
  ]);

  // Load the available refs for the picker whenever the workspace revision changes.
  useEffect(() => {
    if (!refsEnabled || scratch) {
      // oxlint-disable-next-line react/set-state-in-effect -- dropping stale refs when the capability disappears.
      setRefs(undefined);
      setRefsStatus("idle");
      setRefsError(undefined);
      return undefined;
    }
    let cancelled = false;
    setRefsStatus("loading");
    setRefsError(undefined);
    client.changes.refs(task.id, task.workspaceRevision).then(
      (next) => {
        if (cancelled) return;
        setRefs(next);
        setRefsStatus("ready");
        if (modeRef.current === "refs") {
          setBaseRef((current) => current ?? next.defaultBase ?? next.local[0] ?? next.remote[0]);
          setHeadRef((current) => current ?? next.currentBranch ?? next.local[0] ?? next.remote[0]);
        }
      },
      (reason: unknown) => {
        if (cancelled) return;
        setRefs(undefined);
        setRefsStatus("error");
        setRefsError(describeError(reason));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, refsEnabled, refsNonce, scratch, task.id, task.workspaceRevision]);

  // Reset per-scope data whenever the task, revision or comparison changes.
  useEffect(() => {
    generationRef.current += 1;
    fetchSeqRef.current += 1;
    patchCacheRef.current = new ParsedPatchCache(scopeKey);
    patchRequestsRef.current.clear();
    // oxlint-disable-next-line react/set-state-in-effect -- a new comparison scope starts with fresh per-scope state.
    setPatches(new Map());
    setCollapseState(undefined);
    setSelectedPath(undefined);
    setPendingScrollPath(undefined);
    setError(undefined);
    setRefreshing(false);
    if (scratch) {
      setLoading(false);
      setCustomSnapshot(undefined);
      setCustomSnapshotScope(undefined);
      return;
    }
    if (refsPending) {
      setCustomSnapshot(undefined);
      setCustomSnapshotScope(undefined);
      setLoading(false);
      return;
    }
    if (compare === undefined) {
      // The default comparison follows `changes.watch`; this refresh catches external edits.
      setLoading(watchedRef.current === undefined);
      const generation = generationRef.current;
      client.changes.refresh(task.id).then(
        () => {
          if (generation !== generationRef.current) return;
          setLoading(false);
          setReloadEpoch((current) => current + 1);
        },
        (reason: unknown) => {
          if (generation !== generationRef.current) return;
          setLoading(false);
          setError(describeError(reason));
        },
      );
      return;
    }
    setCustomSnapshot(undefined);
    setCustomSnapshotScope(undefined);
    setLoading(true);
    const generation = generationRef.current;
    const seq = ++fetchSeqRef.current;
    client.changes.files(task.id, compare).then(
      (next) => {
        if (
          generation !== generationRef.current ||
          seq !== fetchSeqRef.current ||
          requestContextRef.current.scopeKey !== scopeKey
        ) {
          return;
        }
        setCustomSnapshot(next);
        setCustomSnapshotScope(scopeKey);
        setError(undefined);
        setLoading(false);
        setReloadEpoch((current) => current + 1);
      },
      (reason: unknown) => {
        if (generation !== generationRef.current || seq !== fetchSeqRef.current) return;
        setError(describeError(reason));
        setLoading(false);
      },
    );
  }, [client, compare, refsPending, scratch, scopeKey, task.id]);

  // Clean up pending async work and object URLs on unmount.
  useEffect(
    () => () => {
      generationRef.current += 1;
      nearViewportPathsRef.current.clear();
      patchRequestsRef.current.clear();
      for (const url of imageUrlsRef.current.values()) URL.revokeObjectURL(url);
      imageUrlsRef.current.clear();
    },
    [],
  );

  useEffect(
    () => () => {
      for (const url of imageUrlsRef.current.values()) URL.revokeObjectURL(url);
      imageUrlsRef.current.clear();
    },
    [reloadEpoch, scopeKey],
  );

  const loadImage = useCallback(
    async (path: string): Promise<{ src: string; name: string } | undefined> => {
      const cached = imageUrlsRef.current.get(path);
      if (cached !== undefined) {
        return { src: cached, name: path.slice(path.lastIndexOf("/") + 1) };
      }
      const generation = generationRef.current;
      const epoch = reloadEpochRef.current;
      const workspaceRevision = snapshotRef.current?.workspaceRevision ?? task.workspaceRevision;
      const bytes = await client.connection.api.files
        .read({ scope: { taskId: task.id, workspaceRevision }, path })
        .catch(() => undefined);
      if (bytes === undefined || bytes.media !== "image") return undefined;
      if (generation !== generationRef.current || epoch !== reloadEpochRef.current) {
        return undefined;
      }
      let url: string;
      try {
        url = URL.createObjectURL(new Blob([decodeBase64(bytes.bytes)], { type: bytes.mime }));
      } catch {
        return undefined;
      }
      imageUrlsRef.current.set(path, url);
      return { src: url, name: bytes.name };
    },
    [client, task.id, task.workspaceRevision],
  );

  const refresh = useCallback(() => {
    if (scratch) return;
    const context = requestContextRef.current;
    if (context.refsPending) {
      setError(undefined);
      setRefsNonce((current) => current + 1);
      return;
    }
    setRefreshing(true);
    const generation = generationRef.current;
    const seq = ++fetchSeqRef.current;
    const request: Promise<TaskChanges | undefined> =
      context.compare === undefined
        ? client.changes.refresh(context.taskId).then(() => undefined)
        : client.changes.files(context.taskId, context.compare);
    request
      .then(
        (next) => {
          if (
            generation !== generationRef.current ||
            seq !== fetchSeqRef.current ||
            requestContextRef.current.scopeKey !== context.scopeKey
          ) {
            return;
          }
          if (next !== undefined) {
            setCustomSnapshot(next);
            setCustomSnapshotScope(context.scopeKey);
          }
          setError(undefined);
          setReloadEpoch((current) => current + 1);
          setRefsNonce((current) => current + 1);
        },
        (reason: unknown) => {
          if (
            generation !== generationRef.current ||
            seq !== fetchSeqRef.current ||
            requestContextRef.current.scopeKey !== context.scopeKey
          ) {
            return;
          }
          setError(describeError(reason));
        },
      )
      .finally(() => {
        if (generation === generationRef.current) setRefreshing(false);
      });
  }, [client, scratch]);

  const reloadSilently = useCallback(() => {
    if (scratch) return;
    const context = requestContextRef.current;
    if (context.compare === undefined || modeRef.current === "refs") return;
    const generation = generationRef.current;
    const seq = ++fetchSeqRef.current;
    client.changes.files(context.taskId, context.compare).then(
      (next) => {
        if (
          generation !== generationRef.current ||
          seq !== fetchSeqRef.current ||
          requestContextRef.current.scopeKey !== context.scopeKey
        ) {
          return;
        }
        setCustomSnapshot(next);
        setCustomSnapshotScope(context.scopeKey);
        setError(undefined);
        setReloadEpoch((current) => current + 1);
      },
      () => undefined,
    );
  }, [client, scratch]);

  // Watch ticks refresh working-tree comparisons; refs mode ignores workspace ticks.
  useEffect(() => {
    const previous = lastWatchRef.current;
    lastWatchRef.current = { taskId: task.id, snapshot: watched };
    if (previous === undefined || previous.taskId !== task.id) return;
    if (previous.snapshot === watched || previous.snapshot === undefined) return;
    if (scratch || mode === "refs" || !featuresResolved) return;
    if (loadingRef.current) return;
    if (compare === undefined) {
      // An older server without `changes.compare.v1` has no custom snapshot to reload; bumping the
      // epoch lets expanded headers re-fetch their patches without clearing loaded content.
      // oxlint-disable-next-line react/set-state-in-effect -- the watch tick invalidates settled patches.
      setReloadEpoch((current) => current + 1);
      return;
    }
    reloadSilently();
  }, [watched, task.id, scratch, compare, mode, featuresResolved, reloadSilently]);

  const buildPatchState = useCallback(
    (path: string, diff: ChangeDiff): { state: DiffCodeViewPatch; evicted: readonly string[] } => {
      if (diff.binary || diff.text === null) {
        return {
          state: { status: "ready", diff, parsed: { kind: "raw" } },
          evicted: [],
        };
      }
      const cached = patchCacheRef.current.get(path);
      if (cached !== undefined && cached.source === diff.text) {
        return { state: { status: "ready", diff, parsed: cached.parsed }, evicted: [] };
      }
      const parsed = parseDiffPatch(diff.text, `${scopeKey}:${path}:${reloadEpochRef.current}`);
      const isPinned = (key: string) => nearViewportPathsRef.current.has(key);
      const evicted = patchCacheRef.current.set(
        path,
        diff.text,
        parsed,
        patchTextBytes(diff.text),
        isPinned,
      );
      return { state: { status: "ready", diff, parsed }, evicted };
    },
    [scopeKey],
  );

  const requestPatch = useCallback(
    (path: string, force = false) => {
      if (scratch) return;
      const context = requestContextRef.current;
      const requestScopeKey = context.scopeKey;
      const epoch = reloadEpochRef.current;
      const existingRaw = patchesRef.current.get(path);
      const existing = existingRaw?.scopeKey === requestScopeKey ? existingRaw : undefined;
      if (
        !force &&
        existing !== undefined &&
        existing.epoch === epoch &&
        (existing.state.status === "loading" ||
          existing.state.status === "ready" ||
          existing.state.status === "error")
      ) {
        return;
      }
      const previousRequest = patchRequestsRef.current.get(path);
      if (!force && previousRequest?.active === true && previousRequest.epoch === epoch) return;
      const token = (previousRequest?.token ?? 0) + 1;
      patchRequestsRef.current.set(path, { token, epoch, active: true });
      const generation = generationRef.current;
      const workspaceRevision =
        snapshotRef.current?.workspaceRevision ?? context.taskWorkspaceRevision;

      const setEntry = (
        state: DiffCodeViewPatch,
        settledEpoch: number,
        evicted: readonly string[] = [],
      ) => {
        patchVersionRef.current += 1;
        const entry: PatchEntry = {
          state,
          epoch: settledEpoch,
          version: patchVersionRef.current,
          scopeKey: requestScopeKey,
        };
        setPatches((current) => {
          const next = new Map(current);
          for (const evictedPath of evicted) {
            if (evictedPath !== path) next.delete(evictedPath);
          }
          if (evicted.includes(path)) next.delete(path);
          else next.set(path, entry);
          return next;
        });
      };

      const settle = () => {
        const request = patchRequestsRef.current.get(path);
        if (request !== undefined && request.token === token) {
          patchRequestsRef.current.set(path, { ...request, active: false });
        }
      };

      if (existing?.state.status !== "ready") {
        setEntry({ status: "loading" }, epoch);
      }

      void limiter
        .run(() => client.changes.diff(context.taskId, path, context.compare, workspaceRevision))
        .then(
          (diff: ChangeDiff) => {
            if (
              token !== patchRequestsRef.current.get(path)?.token ||
              generation !== generationRef.current
            ) {
              return;
            }
            const built = buildPatchState(path, diff);
            settle();
            setEntry(built.state, epoch, built.evicted);
          },
          (reason: unknown) => {
            if (
              token !== patchRequestsRef.current.get(path)?.token ||
              generation !== generationRef.current
            ) {
              return;
            }
            settle();
            setEntry({ status: "error", message: describeError(reason) }, epoch);
          },
        );
    },
    [buildPatchState, client, limiter, scratch],
  );

  const retryPatch = useCallback(
    (path: string) => {
      requestPatch(path, true);
    },
    [requestPatch],
  );

  const onNearViewportChange = useCallback((path: string, near: boolean) => {
    const nearPaths = nearViewportPathsRef.current;
    if (near) {
      nearPaths.add(path);
      return;
    }
    nearPaths.delete(path);
    const evicted = patchCacheRef.current.prune((key) => nearPaths.has(key));
    if (evicted.length === 0) return;
    setPatches((current) => {
      let next: Map<string, PatchEntry> | undefined;
      for (const evictedPath of evicted) {
        if (!current.has(evictedPath)) continue;
        next ??= new Map(current);
        next.delete(evictedPath);
      }
      return next ?? current;
    });
  }, []);

  const expanded =
    collapseState?.scopeKey === scopeKey ? collapseState.expanded : defaultExpandedFor(files);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- the snapshot's files reconcile the per-scope collapse map.
    setCollapseState((current) => {
      const autoCollapse = shouldAutoCollapse(files);
      const known = new Set(files.map((file) => file.path));
      if (current === undefined || current.scopeKey !== scopeKey) {
        return { scopeKey, expanded: defaultExpandedFor(files), known };
      }
      const next = new Set<string>();
      for (const file of files) {
        if (current.known.has(file.path)) {
          if (current.expanded.has(file.path)) next.add(file.path);
        } else if (!autoCollapse) {
          next.add(file.path);
        }
      }
      if (sameSet(current.expanded, next) && sameSet(current.known, known)) return current;
      return { scopeKey, expanded: next, known };
    });
  }, [files, scopeKey]);

  useEffect(() => {
    if (files.length === 0) return;
    if (selectedPath !== undefined && files.some((file) => file.path === selectedPath)) return;
    // oxlint-disable-next-line react/set-state-in-effect -- the selected tree row follows the first file after a refresh.
    setSelectedPath(files[0]?.path);
  }, [files, selectedPath]);

  const toggleCollapse = useCallback(
    (path: string) => {
      setCollapseState((current) => {
        const base =
          current?.scopeKey === scopeKey
            ? current
            : {
                scopeKey,
                expanded: defaultExpandedFor(files),
                known: new Set(files.map((file) => file.path)),
              };
        const next = new Set(base.expanded);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return {
          ...base,
          expanded: next,
          known: new Set([...base.known, ...files.map((file) => file.path)]),
        };
      });
    },
    [files, scopeKey],
  );

  const setAllFilesExpanded = useCallback(
    (expand: boolean) => {
      setCollapseState({
        scopeKey,
        expanded: expand ? new Set(files.map((file) => file.path)) : new Set(),
        known: new Set(files.map((file) => file.path)),
      });
    },
    [files, scopeKey],
  );

  const allCollapsed = files.length > 0 && files.every((file) => !expanded.has(file.path));

  const revealPath = useCallback(
    (path: string) => {
      setSelectedPath(path);
      setCollapseState((current) => {
        const base =
          current?.scopeKey === scopeKey
            ? current
            : {
                scopeKey,
                expanded: defaultExpandedFor(files),
                known: new Set(files.map((file) => file.path)),
              };
        const known = base.known.has(path) ? base.known : new Set([...base.known, path]);
        if (base.expanded.has(path)) {
          return known === base.known ? base : { ...base, known };
        }
        const next = new Set(base.expanded);
        next.add(path);
        return { ...base, expanded: next, known };
      });
      setPendingScrollPath(path);
    },
    [files, scopeKey],
  );

  const selectTreeEntry = useCallback(
    (entry: FileTreeEntry) => {
      revealPath(entry.path);
    },
    [revealPath],
  );

  const renderTreeMenu = useCallback(
    (entry: FileTreeEntry) => (
      <>
        <DropdownMenuItem onClick={() => onOpenFile(entry.path)}>Open</DropdownMenuItem>
        <DropdownMenuItem onClick={() => onOpenFile(entry.path, { alternate: true })}>
          {openLocation === "current" ? "Open to side" : "Open in this group"}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onOpenEditor(entry.path)}>Open in editor</DropdownMenuItem>
        <DropdownMenuItem onClick={() => copyPathWithToast(entry.path)}>
          Copy relative path
        </DropdownMenuItem>
      </>
    ),
    [onOpenEditor, onOpenFile, openLocation],
  );

  const openDiffFile = useCallback(
    (path: string, options?: { alternate?: boolean | undefined }) => {
      onOpenFile(path, options?.alternate === true ? { alternate: true } : undefined);
    },
    [onOpenFile],
  );

  useEffect(() => {
    if (reveal === undefined || snapshot === undefined || !featuresResolved) return;
    const handled = handledRevealRef.current;
    if (handled?.revealId === reveal.revealId && handled.scopeKey === scopeKey) return;
    handledRevealRef.current = { revealId: reveal.revealId, scopeKey };
    if (snapshot.files.some((file) => file.path === reveal.path)) {
      // oxlint-disable-next-line react/set-state-in-effect -- a reveal expands the target file's collapse state.
      revealPath(reveal.path);
    }
    onRevealShown?.(reveal.revealId);
  }, [featuresResolved, onRevealShown, reveal, revealPath, scopeKey, snapshot]);

  useEffect(() => {
    if (pendingScrollPath === undefined) return undefined;
    if (!expanded.has(pendingScrollPath)) return undefined;
    if (snapshot === undefined) return undefined;
    if (!snapshot.files.some((file) => file.path === pendingScrollPath)) {
      // oxlint-disable-next-line react/set-state-in-effect -- forgetting a reveal for a file the refresh removed.
      setPendingScrollPath(undefined);
      return undefined;
    }
    const frame = requestAnimationFrame(() => {
      codeViewRef.current?.scrollToFile(pendingScrollPath);
      setPendingScrollPath(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, pendingScrollPath, snapshot]);

  const codeFiles = useMemo<readonly DiffCodeViewFile[]>(
    () =>
      files.map((file) => {
        const entry = patches.get(file.path);
        return {
          path: file.path,
          oldPath: file.oldPath,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          partial: file.partial,
          binary: file.binary,
          note: file.note,
          patch: entry?.state ?? IDLE_PATCH,
          patchVersion: entry?.version ?? 0,
          patchEpoch: entry?.epoch ?? -1,
        };
      }),
    [files, patches],
  );

  const reviewCommentingAvailable = canComment && onAddReviewComment !== undefined;

  const activeReviewComments = useMemo(() => {
    const records = reviewComments ?? EMPTY_REVIEW_COMMENTS;
    if (records.length === 0) return EMPTY_REVIEW_COMMENTS;
    return records.filter((record) => record.source === "diff" && record.section === summary);
  }, [reviewComments, summary]);

  const buildSelectionRecord = useCallback(
    (
      path: string,
      range: DiffLineRange,
      diffSide: DiffReviewCommentSide,
      comment: string,
    ): ReviewCommentRecord => {
      const entry = patchesRef.current.get(path);
      const patch = entry?.state;
      const diffText = patch?.status === "ready" ? patch.diff.text : null;
      const slice: DiffExcerptResult =
        diffText === null
          ? { excerpt: "" }
          : extractDiffExcerpt(diffText, range.startLine, range.endLine, diffSide);
      const trimmedComment = comment.trim();
      return {
        id: createReviewCommentId(),
        path,
        source: "diff",
        scope: "selection",
        section: summaryRef.current,
        comment: trimmedComment === "" ? "" : truncateReviewCommentText(trimmedComment),
        excerpt: truncateReviewCommentExcerpt(slice.excerpt),
        fenceLanguage: "diff",
        startLine: range.startLine,
        endLine: range.endLine,
        diffSide,
        ...(slice.contextBefore === undefined
          ? {}
          : { contextBefore: truncateReviewCommentContext(slice.contextBefore, "end") }),
        ...(slice.contextAfter === undefined
          ? {}
          : { contextAfter: truncateReviewCommentContext(slice.contextAfter, "start") }),
      };
    },
    [],
  );

  const addDiffQuote = useCallback(
    (path: string, range: DiffLineRange, diffSide: DiffReviewCommentSide): boolean => {
      if (onAddReviewComment === undefined) return false;
      const record = buildSelectionRecord(path, range, diffSide, "");
      return onAddReviewComment(record) !== false;
    },
    [buildSelectionRecord, onAddReviewComment],
  );

  const addDiffLineComment = useCallback(
    (
      path: string,
      range: DiffLineRange,
      diffSide: DiffReviewCommentSide,
      comment: string,
    ): boolean => {
      if (onAddReviewComment === undefined) return false;
      const trimmed = comment.trim();
      if (trimmed === "") return false;
      const record = buildSelectionRecord(path, range, diffSide, trimmed);
      return onAddReviewComment(record) !== false;
    },
    [buildSelectionRecord, onAddReviewComment],
  );

  const addDiffFileComment = useCallback(
    (path: string, comment: string): boolean => {
      if (onAddReviewComment === undefined) return false;
      const trimmed = comment.trim();
      if (trimmed === "") return false;
      const record: ReviewCommentRecord = {
        id: createReviewCommentId(),
        path,
        source: "diff",
        scope: "file",
        section: summaryRef.current,
        comment: truncateReviewCommentText(trimmed),
        excerpt: truncateReviewCommentExcerpt(path),
        fenceLanguage: "",
      };
      return onAddReviewComment(record) !== false;
    },
    [onAddReviewComment],
  );

  useEffect(() => {
    if (scratch || refsPending || snapshot === undefined) return;
    if (!defaultComparison && customSnapshotScope !== scopeKey) return;
    if (onReconcileDiffComments === undefined) return;
    const records = reviewComments ?? EMPTY_REVIEW_COMMENTS;
    if (records.length === 0) return;
    const updates = new Map<string, ReviewCommentRecord>();
    const presentPaths = new Set(snapshot.files.map((file) => file.path));
    const snapshotResult = reconcileDiffCommentsForSnapshot(records, summary, presentPaths, {
      truncated: snapshot.truncated,
    });
    for (const updated of snapshotResult.updates) updates.set(updated.id, updated);
    for (const [path, entry] of patches) {
      if (entry.scopeKey !== scopeKey) continue;
      if (entry.state.status !== "ready") continue;
      const diff = entry.state.diff;
      if (!presentPaths.has(path)) continue;
      const diffText = diff.text !== null && diff.text.trim().length > 0 ? diff.text : path;
      const fileResult = reconcileDiffCommentsForFile(records, path, summary, diffText, {
        truncated: diff.truncated,
      });
      for (const updated of fileResult.updates) updates.set(updated.id, updated);
    }
    if (updates.size === 0) return;
    onReconcileDiffComments([...updates.values()]);
  }, [
    defaultComparison,
    customSnapshotScope,
    scopeKey,
    patches,
    refsPending,
    reviewComments,
    scratch,
    snapshot,
    summary,
    onReconcileDiffComments,
  ]);

  const treeEntries = useMemo(
    () =>
      files.map((file) => ({
        path: file.path,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        note: file.note,
      })),
    [files],
  );

  const refOptions = useMemo(() => {
    if (refs === undefined) return [];
    return [...new Set([...refs.local, ...refs.remote])];
  }, [refs]);

  useEffect(() => {
    onComparisonSummary?.(summary);
  }, [onComparisonSummary, summary]);

  const refsLoading =
    refsPending && refsEnabled && (refsStatus === "loading" || refsStatus === "idle");
  const refsFailed = refsPending && refsEnabled && refsStatus === "error";
  const storeFailed = defaultComparison && watchState.failed && snapshot === undefined;
  const errorMessage = scratch
    ? undefined
    : (error ??
      (refsFailed ? refsError : undefined) ??
      snapshot?.error ??
      (storeFailed ? "Changes are not available from this server." : undefined));
  const hasCustomComparison = compareEnabled && (mode !== "branch" || baseRef !== undefined);
  const cleanMessage = hasCustomComparison ? "No changes in this comparison." : "No changes.";

  useEffect(() => {
    const sidebar = treeSidebarRef.current;
    if (sidebar === null) return;
    sidebar.style.setProperty("--diff-tree-width", `${treeWidth}px`);
  }, [showTree, files.length, treeWidth]);

  const selectMode = (next: CompareMode) => {
    setMode(next);
    if (next === "refs" && refs !== undefined) {
      setBaseRef((current) => current ?? refs.defaultBase ?? refs.local[0] ?? refs.remote[0]);
      setHeadRef((current) => current ?? refs.currentBranch ?? refs.local[0] ?? refs.remote[0]);
    }
  };

  const branchValue = baseRef ?? refs?.defaultBase ?? snapshot?.base.label ?? "";

  const toolbarLeft = (
    <div className="diff-toolbar-left">
      {compareEnabled && !scratch ? (
        <DropdownMenu>
          <DropdownMenuButton>
            <span>{MODE_LABELS[mode]}</span>
            <Icon name="collapse" size="chrome" />
          </DropdownMenuButton>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup
              value={mode}
              onValueChange={(value) => {
                if (value === "uncommitted" || value === "branch" || value === "refs") {
                  selectMode(value);
                }
              }}
            >
              <DropdownMenuRadioItem value="uncommitted" closeOnClick>
                Uncommitted
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="branch" closeOnClick>
                Branch
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="refs" closeOnClick>
                Compare branches
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Button variant="ghost" size="sm" disabled>
          {MODE_LABELS[mode]}
        </Button>
      )}
      {compareEnabled &&
        refsEnabled &&
        refs !== undefined &&
        !scratch &&
        mode !== "uncommitted" && (
          <div className="diff-toolbar-refs">
            {mode === "branch" && (
              <RefPicker
                label="Base ref"
                value={branchValue}
                options={refOptions}
                onChange={setBaseRef}
              />
            )}
            {mode === "refs" && (
              <>
                <RefPicker
                  label="Base ref"
                  value={baseRef ?? ""}
                  options={refOptions}
                  onChange={setBaseRef}
                />
                <RefPicker
                  label="Head ref"
                  value={headRef ?? ""}
                  options={refOptions}
                  onChange={setHeadRef}
                />
              </>
            )}
          </div>
        )}
    </div>
  );

  const toolbarRight = (
    <div className="diff-toolbar-right">
      {snapshot !== undefined && snapshot.files.length > 0 && (
        <span className="diff-toolbar-totals" aria-hidden="true">
          <span className="diff-total-add">+{snapshot.additions}</span>{" "}
          <span className="diff-total-del">-{snapshot.deletions}</span>
        </span>
      )}
      <IconButton
        label={refreshing ? "Refreshing diff…" : "Refresh diff"}
        icon="refresh"
        size="icon-sm"
        spin={refreshing || (loading && snapshot !== undefined)}
        disabled={scratch}
        onClick={refresh}
      />
      <IconButton
        label={allCollapsed ? "Expand all files" : "Collapse all files"}
        icon={allCollapsed ? "expand-all" : "collapse-all"}
        size="icon-sm"
        disabled={scratch || files.length === 0}
        onClick={() => setAllFilesExpanded(allCollapsed)}
      />
      <div className="diff-layout-toggle">
        <SegmentedControl
          aria-label="Diff layout"
          value={layout}
          onValueChange={(value) => {
            const next = value === "split" ? "split" : "unified";
            setLayout(next);
            writeSetting(DEVICE_GLOBAL_KEYS.diffLayout, next);
          }}
        >
          <Hint content="Stacked diff view">
            <SegmentedOption value="unified" aria-label="Stacked diff view" disabled={scratch}>
              <Icon name="stack" size="chrome" />
            </SegmentedOption>
          </Hint>
          <Hint content="Split diff view">
            <SegmentedOption value="split" aria-label="Split diff view" disabled={scratch}>
              <Icon name="split" size="chrome" />
            </SegmentedOption>
          </Hint>
        </SegmentedControl>
      </div>
      <IconButton
        label={wrap ? "Disable line wrapping" : "Enable line wrapping"}
        icon="wrap"
        size="icon-sm"
        variant={wrap ? "secondary" : "ghost"}
        aria-pressed={wrap}
        disabled={scratch}
        onClick={() => {
          setWrap((current) => {
            const next = !current;
            writeSetting(DEVICE_GLOBAL_KEYS.diffLineWrap, String(next));
            return next;
          });
        }}
      />
      <IconButton
        label={showTree ? "Hide file tree" : "Show file tree"}
        icon="tree"
        size="icon-sm"
        variant={showTree ? "secondary" : "ghost"}
        aria-pressed={showTree}
        disabled={scratch}
        onClick={() => {
          setShowTree((current) => {
            const next = !current;
            writeSetting(DEVICE_GLOBAL_KEYS.diffFileTree, String(next));
            return next;
          });
        }}
      />
      {feedback !== undefined && <ReviewFeedbackBar {...feedback} />}
    </div>
  );

  let content: ReactNode;
  if (scratch) {
    content = <div className="diff-notice">Diffs are unavailable for a scratch task.</div>;
  } else if (refsPending) {
    content = refsLoading ? (
      <DiffLoadingSkeleton />
    ) : refsFailed ? (
      <div className="diff-notice" />
    ) : (
      <div className="diff-notice">No refs are available.</div>
    );
  } else if (loading && snapshot === undefined) {
    content = <DiffLoadingSkeleton />;
  } else if (errorMessage !== undefined && files.length === 0) {
    content = <div className="diff-notice" />;
  } else if (files.length === 0) {
    content = <div className="diff-notice">{cleanMessage}</div>;
  } else {
    content = (
      <>
        {showTree && (
          <aside ref={treeSidebarRef} className="diff-sidebar">
            <FileTree
              entries={treeEntries}
              selectedPath={selectedPath}
              onSelect={selectTreeEntry}
              renderMenu={renderTreeMenu}
            />
            <VisualResizeHandle
              label="Resize file tree"
              width={treeWidth}
              min={TREE_WIDTH_MIN}
              max={TREE_WIDTH_MAX}
              onResize={(next) => {
                const width = clampTreeWidth(next);
                setTreeWidth(width);
                writeSetting(DEVICE_GLOBAL_KEYS.diffTreeWidth, String(width));
              }}
            />
          </aside>
        )}
        <div className="diff-document">
          <DiffCodeView
            ref={codeViewRef}
            files={codeFiles}
            expanded={expanded}
            layout={layout}
            wrap={wrap}
            reloadEpoch={reloadEpoch}
            onToggleCollapse={toggleCollapse}
            onRequestPatch={requestPatch}
            onNearViewportChange={onNearViewportChange}
            onRetryFile={retryPatch}
            onOpenFile={openDiffFile}
            onOpenEditor={onOpenEditor}
            openLocation={openLocation}
            loadImage={mode === "refs" ? undefined : loadImage}
            annotations={annotations}
            annotationRevision={annotationRevision}
            canComment={reviewCommentingAvailable}
            reviewComments={activeReviewComments}
            scopeKey={scopeKey}
            onQuoteLines={addDiffQuote}
            onAddComment={addDiffLineComment}
            onAddFileComment={addDiffFileComment}
            onEditComment={onUpdateReviewComment}
            onDeleteComment={onDeleteReviewComment}
            enableLineSelection={enableLineSelection}
            enableGutterUtility={enableGutterUtility}
            selectedLines={selectedLines}
            onSelectedLinesChange={onSelectedLinesChange}
            onLineSelectionStart={onLineSelectionStart}
            onLineSelectionChange={onLineSelectionChange}
            onLineSelectionEnd={onLineSelectionEnd}
            onGutterUtilityClick={onGutterUtilityClick}
            renderGutterUtility={renderGutterUtility}
          />
        </div>
      </>
    );
  }

  return (
    <div className="diff-viewer">
      <div className="diff-toolbar">
        {toolbarLeft}
        {toolbarRight}
      </div>
      {!scratch && snapshot?.truncated === true && (
        <div className="diff-status-strip" role="status">
          Showing the first {TRUNCATED_FILE_LIMIT} changed files.
        </div>
      )}
      {errorMessage !== undefined && (
        <div className="diff-error-strip" role="alert">
          <span className="visual-workspace-alert">{errorMessage}</span>
          <Button variant="outline" size="xs" onClick={refresh}>
            Retry
          </Button>
        </div>
      )}
      <div className="diff-body">{content}</div>
    </div>
  );
}

function RefPicker({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly string[];
  onChange: (value: string) => void;
}) {
  return (
    <Combobox
      items={options}
      value={value}
      onValueChange={(next) => {
        if (typeof next === "string" && next !== "") onChange(next);
      }}
      autoHighlight
    >
      <ComboboxButton layout="text" aria-label={`${label} ${value}`}>
        <Icon name="branch" size="row" />
        <span className="min-w-0 truncate">{value === "" ? label : value}</span>
      </ComboboxButton>
      <ComboboxContent align="start">
        <ComboboxSearch
          variant="band"
          aria-label="Search refs"
          placeholder="Search refs…"
          autoFocus
        />
        <ComboboxEmpty>No matching refs.</ComboboxEmpty>
        <ComboboxList scrollbar="visible">
          {(name: string) => (
            <ComboboxItem key={name} value={name}>
              <span className="min-w-0 flex-1 truncate">{name}</span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

function DiffLoadingSkeleton() {
  return (
    <div className="diff-loading" role="status" aria-label="Loading diff">
      <div className="diff-loading-header" />
      <div className="diff-loading-body">
        <div className="diff-loading-line diff-loading-line-wide" />
        <div className="diff-loading-line diff-loading-line-mid" />
        <div className="diff-loading-line diff-loading-line-wide" />
      </div>
    </div>
  );
}
