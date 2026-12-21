import type { CorralClient } from "@corral/client/corral-client";
import { describeError } from "@corral/client/rpc-errors";
import type { FileListEntry, FileScope, FileSearchEntry } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { FILE_SEARCH_FEATURE } from "../../common/composer-autocomplete.tsx";
import { useServerFeatures } from "../../common/hooks/use-server-features.ts";
import {
  Button,
  DirectoryTree,
  DropdownMenuItem,
  FileResultList,
  IconButton,
  Input,
  Spinner,
  type DirectoryTreeEntry,
  type DirectoryTreeListing,
} from "../../common/ui/index.ts";
import type { OpenFileTarget } from "./file-viewer.tsx";

export const FILES_LIST_FEATURE = "files.list.v1";

const SEARCH_DEBOUNCE_MS = 120;
const SEARCH_SPINNER_DELAY_MS = 150;
const SEARCH_RESULT_LIMIT = 80;
/** Expand-all follows directories lazily; the bound keeps a symlink cycle from running forever. */
const MAX_EXPAND_ALL_DIRECTORIES = 500;

export interface FileExplorerProps {
  client: CorralClient;
  scope: FileScope;
  openLocation: "beside" | "current";
  /** Opens or previews a workspace file according to the options (`preview: true` is the slot). */
  onOpenFile: (path: string, options?: OpenFileTarget) => void;
  onOpenEditor: (path: string) => void;
  onCopyPath: (path: string) => void;
  /** Inserts a file mention into the task's primary chat draft; omitted when there is no chat. */
  onAddToChat?: ((path: string) => void) | undefined;
}

function scopeKeyOf(scope: FileScope): string {
  return "sessionId" in scope
    ? `session:${scope.sessionId}`
    : `task:${scope.taskId}:${scope.workspaceRevision}`;
}

function entryOfList(entry: FileListEntry): DirectoryTreeEntry {
  return { name: entry.name, path: entry.path, kind: entry.kind, ignored: entry.ignored };
}

function entryOfSearch(entry: FileSearchEntry): DirectoryTreeEntry {
  return { name: entry.name, path: entry.path, kind: entry.kind, ignored: false };
}

/**
 * The workspace file browser: a lazy directory tree with a compact workspace-wide filter, a
 * single-click preview slot, and explicit pin/menu actions. Reads are capability-gated by
 * `files.list.v1`; an older server gets a clean unsupported state and no `files.list` call.
 */
export function FileExplorer({
  client,
  scope,
  openLocation,
  onOpenFile,
  onOpenEditor,
  onCopyPath,
  onAddToChat,
}: FileExplorerProps) {
  const features = useServerFeatures(client);
  const featuresReady = features !== undefined;
  const canList = features?.includes(FILES_LIST_FEATURE) === true;
  const unsupported = featuresReady && !canList;
  const searchEnabled = features?.includes(FILE_SEARCH_FEATURE) === true;
  const scopeKey = scopeKeyOf(scope);
  const scopeRef = useRef(scope);
  useLayoutEffect(() => {
    scopeRef.current = scope;
  }, [scope]);

  const loadEpoch = useRef(0);
  const expandEpoch = useRef(0);
  const searchEpoch = useRef(0);

  const [root, setRoot] = useState<DirectoryTreeListing>({ status: "loading" });
  const rootRef = useRef<DirectoryTreeListing>(root);
  const setRootListing = useCallback((next: DirectoryTreeListing) => {
    rootRef.current = next;
    setRoot(next);
  }, []);

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const expandedRef = useRef<ReadonlySet<string>>(expanded);
  const setExpandedSet = useCallback((next: ReadonlySet<string>) => {
    expandedRef.current = next;
    setExpanded(next);
  }, []);

  const [listings, setListings] = useState<ReadonlyMap<string, DirectoryTreeListing>>(
    () => new Map(),
  );
  const listingsRef = useRef<ReadonlyMap<string, DirectoryTreeListing>>(listings);
  const setListingsMap = useCallback((next: ReadonlyMap<string, DirectoryTreeListing>) => {
    listingsRef.current = next;
    setListings(next);
  }, []);
  const patchListing = useCallback(
    (path: string, listing: DirectoryTreeListing) => {
      const next = new Map(listingsRef.current);
      next.set(path, listing);
      setListingsMap(next);
    },
    [setListingsMap],
  );

  const [allExpanded, setAllExpanded] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const [query, setQuery] = useState("");
  const [searchEntries, setSearchEntries] = useState<readonly FileSearchEntry[]>([]);
  const [searching, setSearching] = useState(false);
  const [showSearchSpinner, setShowSearchSpinner] = useState(false);
  const [searchError, setSearchError] = useState<string | undefined>(undefined);
  const [searchNonce, setSearchNonce] = useState(0);
  const searchTrimmed = query.trim();
  const filterMode = searchTrimmed !== "";

  const requestListing = useCallback(
    async (path: string): Promise<DirectoryTreeListing> => {
      try {
        const result = await client.connection.api.files.list({
          scope: scopeRef.current,
          ...(path === "" ? {} : { path }),
        });
        return { status: "loaded", entries: result.entries, truncated: result.truncated };
      } catch (error) {
        return { status: "error", message: describeError(error) };
      }
    },
    [client],
  );

  const fetchRoot = useCallback(
    async (generation: number) => {
      const listing = await requestListing("");
      if (generation !== loadEpoch.current) return;
      setRootListing(listing);
    },
    [requestListing, setRootListing],
  );

  const loadDirectoryEntry = useCallback(
    async (path: string) => {
      const generation = loadEpoch.current;
      patchListing(path, { status: "loading" });
      const listing = await requestListing(path);
      if (generation !== loadEpoch.current) return;
      patchListing(path, listing);
    },
    [patchListing, requestListing],
  );

  // The task key remounts this pane when the workspace changes, so this effect owns only the
  // first load and the cleanup that invalidates work still in flight.
  useEffect(() => {
    if (!canList) return undefined;
    const generation = ++loadEpoch.current;
    void fetchRoot(generation);
    return () => {
      loadEpoch.current += 1;
      expandEpoch.current += 1;
      searchEpoch.current += 1;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- scopeKey reloads the tree when a caller reuses the pane for another workspace.
  }, [canList, fetchRoot, scopeKey]);

  useEffect(() => {
    if (!searching) return undefined;
    const timer = window.setTimeout(() => setShowSearchSpinner(true), SEARCH_SPINNER_DELAY_MS);
    return () => window.clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new query restarts the 150 ms spinner delay.
  }, [query, searching]);

  useEffect(() => {
    if (searchTrimmed === "" || !canList || !searchEnabled) return undefined;
    const generation = ++searchEpoch.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void client.connection.api.files
        .search(
          { scope: scopeRef.current, query: searchTrimmed, limit: SEARCH_RESULT_LIMIT },
          { signal: controller.signal },
        )
        .then(
          (result) => {
            if (generation !== searchEpoch.current) return;
            setSearchEntries(result.entries.filter((entry) => entry.kind === "file"));
            setSearchError(undefined);
            setSearching(false);
            setShowSearchSpinner(false);
          },
          (error: unknown) => {
            if (generation !== searchEpoch.current || controller.signal.aborted) return;
            setSearchEntries([]);
            setSearchError(describeError(error));
            setSearching(false);
            setShowSearchSpinner(false);
          },
        );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- searchNonce retries the same query.
  }, [canList, client, searchEnabled, searchNonce, searchTrimmed]);

  const changeQuery = useCallback(
    (next: string) => {
      if (next.trim() === query.trim()) {
        setQuery(next);
        return;
      }
      searchEpoch.current += 1;
      setQuery(next);
      setSearchEntries([]);
      setSearchError(undefined);
      setShowSearchSpinner(false);
      setSearching(next.trim() !== "" && canList && searchEnabled);
    },
    [canList, query, searchEnabled],
  );

  const clearSearch = useCallback(() => {
    changeQuery("");
  }, [changeQuery]);

  const retrySearch = useCallback(() => {
    searchEpoch.current += 1;
    setSearchError(undefined);
    setShowSearchSpinner(false);
    setSearching(query.trim() !== "" && canList && searchEnabled);
    setSearchNonce((nonce) => nonce + 1);
  }, [canList, query, searchEnabled]);

  const toggleDirectory = useCallback(
    (entry: DirectoryTreeEntry) => {
      expandEpoch.current += 1;
      setAllExpanded(false);
      const current = expandedRef.current;
      const next = new Set(current);
      if (next.has(entry.path)) {
        next.delete(entry.path);
        setExpandedSet(next);
        return;
      }
      next.add(entry.path);
      setExpandedSet(next);
      const existing = listingsRef.current.get(entry.path);
      if (existing === undefined || existing.status === "error") {
        void loadDirectoryEntry(entry.path);
      }
    },
    [loadDirectoryEntry, setExpandedSet],
  );

  const refresh = useCallback(() => {
    if (!canList) return;
    const generation = ++loadEpoch.current;
    expandEpoch.current += 1;
    setAllExpanded(false);
    setRefreshing(true);
    setRootListing({ status: "loading" });
    const expandedPaths = [...expandedRef.current];
    if (expandedPaths.length > 0) {
      const loading = new Map<string, DirectoryTreeListing>();
      for (const path of expandedPaths) loading.set(path, { status: "loading" });
      setListingsMap(loading);
    }
    if (searchTrimmed !== "") {
      retrySearch();
    }
    const rootPromise = fetchRoot(generation);
    const folderPromises = expandedPaths.map(async (path) => {
      const listing = await requestListing(path);
      if (generation !== loadEpoch.current) return;
      patchListing(path, listing);
    });
    void Promise.all([rootPromise, ...folderPromises]).finally(() => {
      if (generation === loadEpoch.current) setRefreshing(false);
    });
  }, [
    canList,
    fetchRoot,
    patchListing,
    requestListing,
    retrySearch,
    searchTrimmed,
    setListingsMap,
    setRootListing,
  ]);

  const toggleAllFolders = useCallback(() => {
    if (!canList) return;
    if (allExpanded) {
      expandEpoch.current += 1;
      setAllExpanded(false);
      setExpandedSet(new Set());
      return;
    }
    const currentRoot = rootRef.current;
    if (currentRoot.status !== "loaded") return;
    const generation = loadEpoch.current;
    const expandGeneration = ++expandEpoch.current;
    setAllExpanded(true);
    const cancelled = () =>
      generation !== loadEpoch.current || expandGeneration !== expandEpoch.current;
    const expandedPaths = new Set(expandedRef.current);
    const knownListings = new Map(listingsRef.current);
    const queue = currentRoot.entries
      .filter((entry) => entry.kind === "directory" && !entry.ignored)
      .map(entryOfList);
    let expandedCount = 0;
    void (async () => {
      while (queue.length > 0 && expandedCount < MAX_EXPAND_ALL_DIRECTORIES) {
        if (cancelled()) return;
        const entry = queue.shift();
        if (entry === undefined) continue;
        expandedCount += 1;
        expandedPaths.add(entry.path);
        setExpandedSet(new Set(expandedPaths));
        let listing = knownListings.get(entry.path);
        if (listing === undefined || listing.status !== "loaded") {
          if (listing?.status !== "loading") {
            knownListings.set(entry.path, { status: "loading" });
            setListingsMap(new Map(knownListings));
          }
          // oxlint-disable-next-line no-await-in-loop -- lazy directory traversal needs each listing before its children.
          const fetched = await requestListing(entry.path);
          if (cancelled()) return;
          listing = fetched;
          knownListings.set(entry.path, listing);
          setListingsMap(new Map(knownListings));
        }
        if (listing.status === "loaded") {
          for (const child of listing.entries) {
            if (child.kind === "directory" && !child.ignored) queue.push(entryOfList(child));
          }
        }
      }
    })();
  }, [allExpanded, canList, requestListing, setExpandedSet, setListingsMap]);

  const openFileActivation = useCallback(
    (entry: DirectoryTreeEntry, activation: "default" | "alternate" | "editor") => {
      if (activation === "editor") {
        onOpenEditor(entry.path);
        return;
      }
      onOpenFile(entry.path, {
        preview: true,
        ...(activation === "alternate" ? { alternate: true } : {}),
      });
    },
    [onOpenEditor, onOpenFile],
  );

  const pinFile = useCallback(
    (entry: DirectoryTreeEntry) => {
      onOpenFile(entry.path);
    },
    [onOpenFile],
  );

  const renderFileMenu = useCallback(
    (entry: DirectoryTreeEntry) => (
      <>
        <DropdownMenuItem onClick={() => onOpenFile(entry.path)}>Open</DropdownMenuItem>
        <DropdownMenuItem onClick={() => onOpenFile(entry.path, { alternate: true })}>
          {openLocation === "current" ? "Open to side" : "Open in this group"}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onOpenEditor(entry.path)}>Open in editor</DropdownMenuItem>
        <DropdownMenuItem onClick={() => onCopyPath(entry.path)}>
          Copy relative path
        </DropdownMenuItem>
        {onAddToChat !== undefined && (
          <DropdownMenuItem onClick={() => onAddToChat(entry.path)}>Add to chat</DropdownMenuItem>
        )}
      </>
    ),
    [onAddToChat, onCopyPath, onOpenEditor, onOpenFile, openLocation],
  );

  const renderDirectoryMenu = useCallback(
    (entry: DirectoryTreeEntry) => (
      <>
        <DropdownMenuItem onClick={() => onCopyPath(entry.path)}>
          Copy relative path
        </DropdownMenuItem>
        {expanded.has(entry.path) && (
          <DropdownMenuItem onClick={() => void loadDirectoryEntry(entry.path)}>
            Refresh folder
          </DropdownMenuItem>
        )}
      </>
    ),
    [expanded, loadDirectoryEntry, onCopyPath],
  );

  const hasFolders = useMemo(() => {
    if (root.status === "loaded" && root.entries.some((entry) => entry.kind === "directory")) {
      return true;
    }
    for (const listing of listings.values()) {
      if (
        listing.status === "loaded" &&
        listing.entries.some((entry) => entry.kind === "directory" && !entry.ignored)
      ) {
        return true;
      }
    }
    return expanded.size > 0;
  }, [expanded, listings, root]);

  const header = (
    <div className="file-explorer-header">
      <div className="file-explorer-search">
        <Input
          type="search"
          aria-label="Search files"
          placeholder="Search files…"
          value={query}
          disabled={!canList || !searchEnabled}
          onChange={(event) => changeQuery(event.target.value)}
        />
        {showSearchSpinner && (
          <span role="status" aria-label="Searching files" className="file-explorer-search-state">
            <Spinner />
          </span>
        )}
        {query !== "" && (
          <IconButton
            label="Clear search"
            icon="close"
            size="icon-sm"
            disabled={!canList}
            onClick={clearSearch}
          />
        )}
      </div>
      <div className="file-explorer-actions">
        <IconButton
          label="Refresh files"
          icon="refresh"
          size="icon-sm"
          spin={canList && (refreshing || root.status === "loading")}
          disabled={!canList}
          onClick={refresh}
        />
        <IconButton
          label={allExpanded ? "Collapse all folders" : "Expand all folders"}
          icon={allExpanded ? "collapse-all" : "expand-all"}
          size="icon-sm"
          disabled={!canList || !hasFolders || root.status !== "loaded"}
          onClick={toggleAllFolders}
        />
      </div>
    </div>
  );

  let body: ReactNode;
  if (!featuresReady) {
    body = (
      <div className="file-explorer-state" role="status" aria-label="Loading files">
        <Spinner />
      </div>
    );
  } else if (unsupported) {
    body = (
      <div className="file-explorer-state" role="status">
        <span className="file-explorer-state-title">File explorer unavailable</span>
      </div>
    );
  } else if (filterMode) {
    if (searchError !== undefined) {
      body = (
        <div className="file-explorer-state" role="alert">
          <span className="file-explorer-state-title">{searchError}</span>
          <Button variant="outline" size="xs" onClick={retrySearch}>
            Retry
          </Button>
        </div>
      );
    } else if (!searching && searchEntries.length === 0) {
      body = <div className="file-explorer-state">No matching files.</div>;
    } else {
      body = (
        <FileResultList
          label="Matching files"
          entries={searchEntries.map(entryOfSearch)}
          onActivateFile={openFileActivation}
          onPinFile={pinFile}
          renderFileMenu={renderFileMenu}
        />
      );
    }
  } else {
    body = (
      <DirectoryTree
        label="Workspace files"
        root={root}
        expanded={expanded}
        listings={listings}
        onToggle={toggleDirectory}
        onActivateFile={openFileActivation}
        onPinFile={pinFile}
        onRetry={(path) => {
          if (path === "") refresh();
          else void loadDirectoryEntry(path);
        }}
        renderFileMenu={renderFileMenu}
        renderDirectoryMenu={renderDirectoryMenu}
      />
    );
  }

  return (
    <div className="file-explorer">
      {header}
      {body}
    </div>
  );
}
