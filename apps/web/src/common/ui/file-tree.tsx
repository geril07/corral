import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { activationFromMouse, type LinkActivation } from "../lib/link-activation.ts";
import { cn } from "../lib/cn.ts";
import {
  buildFileTree,
  collectFolderPaths,
  flattenFileTree,
  type FileTreeEntry,
  type FileTreeFileNode,
  type FileTreeFolderNode,
  type FlatFileTreeRow,
} from "./file-tree-model.ts";
import { DisclosureIcon, Icon } from "./icon.tsx";
import { FileTypeIcon } from "./file-type-icon.tsx";
import { IconButton } from "./icon-button.tsx";
import { AnchoredRowMenu, type RowMenuAnchor } from "./row-menu.tsx";
import { Spinner } from "./spinner.tsx";
import { Button } from "./button.tsx";

const STATUS_TONE: Readonly<Record<string, string>> = {
  A: "text-status-done",
  D: "text-destructive",
  M: "text-muted-foreground",
  R: "text-status-working",
  "?": "text-faint",
};

function statusGlyph(status: string | null | undefined): string {
  return status === null || status === undefined || status === "" ? "?" : status;
}

export interface FileTreeProps<T extends FileTreeEntry = FileTreeEntry> {
  entries: readonly T[];
  /** Header label and tree accessible name. */
  label?: string | undefined;
  selectedPath?: string | null | undefined;
  onSelect?: ((entry: T) => void) | undefined;
  /** Secondary actions for a file row, rendered on right-click. */
  renderMenu?: ((entry: T) => ReactNode) | undefined;
}

function rowId(node: FlatFileTreeRow["node"]): string {
  return node.id;
}

function anchorForContextMenu(event: MouseEvent): RowMenuAnchor {
  const target = event.currentTarget;
  if (event.clientX === 0 && event.clientY === 0 && target instanceof Element) return target;
  const x = event.clientX;
  const y = event.clientY;
  return { getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) };
}

interface FileTreeFileRowProps<T extends FileTreeEntry> {
  node: FileTreeFileNode<T>;
  depth: number;
  selected: boolean;
  active: boolean;
  onFocusRow: (id: string) => void;
  onClickEntry: (entry: T) => void;
  registerRow: (id: string, element: HTMLButtonElement | null) => void;
  onContextMenu?: ((entry: T, anchor: RowMenuAnchor) => void) | undefined;
}

function FileTreeFileRowInner<T extends FileTreeEntry>({
  node,
  depth,
  selected,
  active,
  onFocusRow,
  onClickEntry,
  registerRow,
  onContextMenu,
}: FileTreeFileRowProps<T>) {
  const { entry } = node;
  const status = statusGlyph(entry.status);
  return (
    <button
      ref={(element) => registerRow(node.id, element)}
      type="button"
      role="treeitem"
      aria-selected={selected}
      aria-label={entry.path}
      tabIndex={active ? 0 : -1}
      data-file-tree-id={node.id}
      className={cn(
        "flex h-7 w-full min-w-0 items-center gap-1.5 pe-2 text-left text-xs outline-hidden select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected
          ? "bg-layer-03 text-foreground"
          : "text-muted-foreground hover:bg-hover hover:text-foreground",
      )}
      style={{ paddingInlineStart: 12 + depth * 12 }}
      onFocus={() => onFocusRow(node.id)}
      onClick={() => {
        onFocusRow(node.id);
        onClickEntry(entry);
      }}
      onContextMenu={
        onContextMenu === undefined
          ? undefined
          : (event) => {
              event.preventDefault();
              event.currentTarget.focus();
              onContextMenu(entry, anchorForContextMenu(event));
            }
      }
    >
      <span
        className={cn(
          "w-3 shrink-0 text-center font-mono text-xs font-label",
          STATUS_TONE[status] ?? "text-muted-foreground",
        )}
        aria-hidden="true"
      >
        {status}
      </span>
      <FileTypeIcon path={entry.path} size="row" />
      <span className="min-w-0 flex-1 truncate">{node.name}</span>
      {(entry.additions !== undefined || entry.deletions !== undefined) && (
        <span className="shrink-0 font-mono text-xs tabular-nums" aria-hidden="true">
          {entry.additions !== undefined && (
            <span className="text-status-done">+{entry.additions}</span>
          )}
          {entry.additions !== undefined && entry.deletions !== undefined && " "}
          {entry.deletions !== undefined && (
            <span className="text-destructive">-{entry.deletions}</span>
          )}
        </span>
      )}
    </button>
  );
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- memo erases the generic call signature while keeping the same component at runtime.
const FileTreeFileRow = memo(FileTreeFileRowInner) as typeof FileTreeFileRowInner;

interface FileTreeFolderRowProps<T extends FileTreeEntry> {
  node: FileTreeFolderNode<T>;
  depth: number;
  open: boolean;
  active: boolean;
  onFocusRow: (id: string) => void;
  onToggleFolder: (path: string) => void;
  registerRow: (id: string, element: HTMLButtonElement | null) => void;
}

function FileTreeFolderRowInner<T extends FileTreeEntry>({
  node,
  depth,
  open,
  active,
  onFocusRow,
  onToggleFolder,
  registerRow,
}: FileTreeFolderRowProps<T>) {
  return (
    <button
      ref={(element) => registerRow(node.id, element)}
      type="button"
      role="treeitem"
      aria-expanded={open}
      tabIndex={active ? 0 : -1}
      data-file-tree-id={node.id}
      className="flex h-7 w-full min-w-0 items-center gap-1.5 pe-2 text-left text-xs text-muted-foreground outline-hidden select-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      style={{ paddingInlineStart: 12 + depth * 12 }}
      onFocus={() => onFocusRow(node.id)}
      onClick={() => {
        onFocusRow(node.id);
        onToggleFolder(node.path);
      }}
    >
      <DisclosureIcon open={open} size="row" />
      <Icon name="folder" size="row" />
      <span className="min-w-0 flex-1 truncate">{node.name}</span>
    </button>
  );
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- memo erases the generic call signature while keeping the same component at runtime.
const FileTreeFolderRow = memo(FileTreeFolderRowInner) as typeof FileTreeFolderRowInner;

/**
 * A lightweight changed-files tree: directory hierarchy, compact rows with change status and
 * line counts, keyboard navigation, folder collapse and optional per-file context menus.
 */
function FileTreeView<T extends FileTreeEntry = FileTreeEntry>({
  entries,
  label = "Files",
  selectedPath,
  onSelect,
  renderMenu,
}: FileTreeProps<T>) {
  const tree = useMemo(() => buildFileTree(entries), [entries]);
  const folders = useMemo(() => collectFolderPaths(tree), [tree]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const selectedId = selectedPath == null ? undefined : `file:${selectedPath}`;
  const [activeIdState, setActiveIdState] = useState<string | undefined>(selectedId);
  const [syncedSelectedId, setSyncedSelectedId] = useState<string | undefined>(selectedId);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const [menuState, setMenuState] = useState<{
    entry: T;
    anchor: RowMenuAnchor;
  } | null>(null);

  const visibleRows = useMemo(() => flattenFileTree(tree, collapsed), [tree, collapsed]);
  const allCollapsed = folders.length > 0 && folders.every((path) => collapsed.has(path));
  if (syncedSelectedId !== selectedId) {
    setSyncedSelectedId(selectedId);
    setActiveIdState(selectedId);
  }
  const activeId =
    activeIdState !== undefined && visibleRows.some((row) => rowId(row.node) === activeIdState)
      ? activeIdState
      : selectedId !== undefined && visibleRows.some((row) => rowId(row.node) === selectedId)
        ? selectedId
        : visibleRows[0] === undefined
          ? undefined
          : rowId(visibleRows[0].node);

  const setActiveId = useCallback((id: string) => {
    setActiveIdState((current) => (current === id ? current : id));
  }, []);

  const focusRow = useCallback(
    (id: string) => {
      setActiveId(id);
      requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
    },
    [setActiveId],
  );

  const registerRow = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element === null) rowRefs.current.delete(id);
    else rowRefs.current.set(id, element);
  }, []);

  const selectEntry = useCallback(
    (entry: T) => {
      onSelect?.(entry);
    },
    [onSelect],
  );

  const openFileMenu = useCallback((entry: T, anchor: RowMenuAnchor) => {
    setMenuState({ entry, anchor });
  }, []);

  const closeMenu = useCallback(() => {
    setMenuState(null);
  }, []);

  const toggleFolder = useCallback((path: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (visibleRows.length === 0) return;
    const currentIndex = Math.max(
      0,
      visibleRows.findIndex((row) => rowId(row.node) === activeId),
    );
    const current = visibleRows[currentIndex];
    if (current === undefined) return;
    const at = (index: number) => visibleRows[Math.max(0, Math.min(visibleRows.length - 1, index))];
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = at(currentIndex + 1);
      if (next !== undefined) focusRow(rowId(next.node));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = at(currentIndex - 1);
      if (next !== undefined) focusRow(rowId(next.node));
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      const first = visibleRows[0];
      if (first !== undefined) focusRow(rowId(first.node));
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      const last = visibleRows[visibleRows.length - 1];
      if (last !== undefined) focusRow(rowId(last.node));
      return;
    }
    if (event.key === "ArrowRight" && current.node.kind === "folder") {
      event.preventDefault();
      if (collapsed.has(current.node.path)) {
        toggleFolder(current.node.path);
      } else {
        const child = visibleRows[currentIndex + 1];
        if (child !== undefined && rowId(child.node) !== rowId(current.node)) {
          focusRow(rowId(child.node));
        }
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (current.node.kind === "folder" && !collapsed.has(current.node.path)) {
        toggleFolder(current.node.path);
      } else if (current.parentFolder !== undefined) {
        focusRow(`folder:${current.parentFolder}`);
      }
    }
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-canvas">
      <div
        data-file-tree-header=""
        className="flex h-9 shrink-0 items-center gap-2 ps-3 pe-2 shadow-[inset_0_-1px_0_var(--border)]"
      >
        <span className="min-w-0 flex-1 truncate text-xs font-label text-foreground">{label}</span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
          {entries.length}
        </span>
        <IconButton
          label={allCollapsed ? "Expand all folders" : "Collapse all folders"}
          icon={allCollapsed ? "expand-all" : "collapse-all"}
          size="chrome"
          disabled={folders.length === 0}
          onClick={() => setCollapsed(allCollapsed ? new Set() : new Set(folders))}
        />
      </div>
      <div
        role="tree"
        aria-label={label}
        className="min-h-0 flex-1 overflow-auto py-1"
        onKeyDown={onKeyDown}
      >
        {visibleRows.map((row) =>
          row.node.kind === "folder" ? (
            <FileTreeFolderRow
              key={row.node.id}
              node={row.node}
              depth={row.depth}
              open={!collapsed.has(row.node.path)}
              active={activeId === row.node.id}
              onFocusRow={setActiveId}
              onToggleFolder={toggleFolder}
              registerRow={registerRow}
            />
          ) : (
            <FileTreeFileRow
              key={row.node.id}
              node={row.node}
              depth={row.depth}
              selected={selectedPath === row.node.entry.path}
              active={activeId === row.node.id}
              onFocusRow={setActiveId}
              onClickEntry={selectEntry}
              registerRow={registerRow}
              onContextMenu={renderMenu === undefined ? undefined : openFileMenu}
            />
          ),
        )}
      </div>
      {menuState !== null && renderMenu !== undefined && (
        <AnchoredRowMenu
          anchor={menuState.anchor}
          label={`File actions for ${menuState.entry.path}`}
          onClose={closeMenu}
        >
          {renderMenu(menuState.entry)}
        </AnchoredRowMenu>
      )}
    </div>
  );
}

/** Memoized so parent state changes that leave the tree props untouched skip every row. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- memo erases the generic call signature while keeping the same component at runtime.
export const FileTree = memo(FileTreeView) as typeof FileTreeView;

/** One direct child of a lazily listed workspace directory. */
export interface DirectoryTreeEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: "directory" | "file";
  readonly ignored: boolean;
}

export type DirectoryTreeListing =
  | { readonly status: "loading" }
  | {
      readonly status: "loaded";
      readonly entries: readonly DirectoryTreeEntry[];
      readonly truncated: boolean;
    }
  | { readonly status: "error"; readonly message: string };

export interface DirectoryTreeProps {
  /** Accessible name of the tree. */
  label: string;
  root: DirectoryTreeListing | undefined;
  expanded: ReadonlySet<string>;
  listings: ReadonlyMap<string, DirectoryTreeListing>;
  selectedPath?: string | undefined;
  onToggle: (entry: DirectoryTreeEntry) => void;
  /** Scheme X activation from a pointer click; keyboard Enter pins through `onPinFile`. */
  onActivateFile: (entry: DirectoryTreeEntry, activation: LinkActivation) => void;
  onPinFile: (entry: DirectoryTreeEntry) => void;
  onRetry: (path: string) => void;
  renderFileMenu?: ((entry: DirectoryTreeEntry) => ReactNode) | undefined;
  renderDirectoryMenu?: ((entry: DirectoryTreeEntry) => ReactNode) | undefined;
}

type DirectoryRow =
  | { readonly kind: "entry"; readonly entry: DirectoryTreeEntry; readonly depth: number }
  | {
      readonly kind: "error";
      readonly path: string;
      readonly name: string;
      readonly depth: number;
      readonly message: string;
    }
  | {
      readonly kind: "truncated";
      readonly path: string;
      readonly depth: number;
      readonly count: number;
    };

function flattenDirectoryRows(
  root: DirectoryTreeListing | undefined,
  expanded: ReadonlySet<string>,
  listings: ReadonlyMap<string, DirectoryTreeListing>,
): readonly DirectoryRow[] {
  if (root === undefined || root.status !== "loaded") return [];
  const rows: DirectoryRow[] = [];
  const visit = (
    entries: readonly DirectoryTreeEntry[],
    depth: number,
    truncated: boolean,
    directoryPath: string,
  ) => {
    for (const entry of entries) {
      rows.push({ kind: "entry", entry, depth });
      if (entry.kind !== "directory" || !expanded.has(entry.path)) continue;
      const listing = listings.get(entry.path);
      if (listing === undefined || listing.status === "loading") continue;
      if (listing.status === "error") {
        rows.push({
          kind: "error",
          path: entry.path,
          name: entry.name,
          depth: depth + 1,
          message: listing.message,
        });
        continue;
      }
      visit(listing.entries, depth + 1, listing.truncated, entry.path);
    }
    if (truncated) {
      rows.push({ kind: "truncated", path: directoryPath, depth, count: entries.length });
    }
  };
  visit(root.entries, 0, root.truncated, "");
  return rows;
}

function directoryRowId(entry: DirectoryTreeEntry): string {
  return `${entry.kind}:${entry.path}`;
}

export interface FileResultListProps {
  label: string;
  entries: readonly DirectoryTreeEntry[];
  onActivateFile: (entry: DirectoryTreeEntry, activation: LinkActivation) => void;
  onPinFile: (entry: DirectoryTreeEntry) => void;
  renderFileMenu?: ((entry: DirectoryTreeEntry) => ReactNode) | undefined;
}

/** Compact flat file results (the explorer's workspace filter), sharing file row activation. */
export function FileResultList({
  label,
  entries,
  onActivateFile,
  onPinFile,
  renderFileMenu,
}: FileResultListProps) {
  const [menuState, setMenuState] = useState<{
    entry: DirectoryTreeEntry;
    anchor: RowMenuAnchor;
  } | null>(null);
  const openFileMenu = useCallback((entry: DirectoryTreeEntry, anchor: RowMenuAnchor) => {
    setMenuState({ entry, anchor });
  }, []);
  const closeMenu = useCallback(() => {
    setMenuState(null);
  }, []);
  return (
    <>
      <div role="list" aria-label={label} className="min-h-0 flex-1 overflow-auto py-1">
        {entries.map((entry) => (
          <div role="listitem" key={entry.path}>
            <button
              type="button"
              aria-label={entry.path}
              className="flex h-7 w-full min-w-0 items-center gap-1.5 px-2 text-left text-xs text-muted-foreground outline-hidden select-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              onMouseDown={(event: MouseEvent<HTMLButtonElement>) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event: MouseEvent<HTMLButtonElement>) => {
                if (event.button !== 1) return;
                event.preventDefault();
                onActivateFile(entry, "alternate");
              }}
              onClick={(event: MouseEvent<HTMLButtonElement>) => {
                if (event.button !== 0) return;
                const activation = activationFromMouse(event);
                if (activation === undefined) return;
                onActivateFile(entry, activation);
              }}
              onContextMenu={
                renderFileMenu === undefined
                  ? undefined
                  : (event) => {
                      event.preventDefault();
                      event.currentTarget.focus();
                      openFileMenu(entry, anchorForContextMenu(event));
                    }
              }
              onDoubleClick={() => onPinFile(entry)}
            >
              <FileTypeIcon path={entry.path} size="row" />
              <span className="min-w-0 flex-1 truncate">{entry.path}</span>
            </button>
          </div>
        ))}
      </div>
      {menuState !== null && renderFileMenu !== undefined && (
        <AnchoredRowMenu
          anchor={menuState.anchor}
          label={`File actions for ${menuState.entry.path}`}
          onClose={closeMenu}
        >
          {renderFileMenu(menuState.entry)}
        </AnchoredRowMenu>
      )}
    </>
  );
}

interface DirectoryEntryRowProps {
  entry: DirectoryTreeEntry;
  depth: number;
  active: boolean;
  open: boolean;
  loading: boolean;
  selected: boolean;
  onFocusRow: (id: string) => void;
  onRegisterRow: (id: string, element: HTMLButtonElement | null) => void;
  onToggle: (entry: DirectoryTreeEntry) => void;
  onActivateFile: (entry: DirectoryTreeEntry, activation: LinkActivation) => void;
  onPinFile: (entry: DirectoryTreeEntry) => void;
  onContextMenu?: ((entry: DirectoryTreeEntry, anchor: RowMenuAnchor) => void) | undefined;
}

function DirectoryEntryRowInner({
  entry,
  depth,
  active,
  open,
  loading,
  selected,
  onFocusRow,
  onRegisterRow,
  onToggle,
  onActivateFile,
  onPinFile,
  onContextMenu,
}: DirectoryEntryRowProps) {
  const isDirectory = entry.kind === "directory";
  const id = directoryRowId(entry);
  const commonClass = cn(
    "flex h-7 w-full min-w-0 items-center gap-1.5 pe-2 text-left text-xs outline-hidden select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
    selected
      ? "bg-layer-03 text-foreground"
      : entry.ignored
        ? "text-faint hover:bg-hover"
        : "text-muted-foreground hover:bg-hover hover:text-foreground",
  );
  const contextMenuHandler =
    onContextMenu === undefined
      ? undefined
      : (event: MouseEvent<HTMLButtonElement>) => {
          event.preventDefault();
          event.currentTarget.focus();
          onContextMenu(entry, anchorForContextMenu(event));
        };
  if (isDirectory) {
    return (
      <button
        ref={(element) => onRegisterRow(id, element)}
        type="button"
        role="treeitem"
        aria-expanded={open}
        aria-busy={loading ? "true" : undefined}
        tabIndex={active ? 0 : -1}
        data-directory-tree-id={id}
        className={commonClass}
        style={{ paddingInlineStart: 8 + depth * 12 }}
        onFocus={() => onFocusRow(id)}
        onClick={() => {
          onFocusRow(id);
          onToggle(entry);
        }}
        onContextMenu={contextMenuHandler}
      >
        <DisclosureIcon open={open} size="row" />
        <Icon name="folder" size="row" />
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        {loading && <Spinner />}
      </button>
    );
  }
  return (
    <button
      ref={(element) => onRegisterRow(id, element)}
      type="button"
      role="treeitem"
      aria-label={entry.path}
      aria-selected={selected}
      tabIndex={active ? 0 : -1}
      data-directory-tree-id={id}
      className={commonClass}
      style={{ paddingInlineStart: 8 + depth * 12 + 16 }}
      onFocus={() => onFocusRow(id)}
      onMouseDown={(event: MouseEvent<HTMLButtonElement>) => {
        if (event.button === 1) event.preventDefault();
      }}
      onAuxClick={(event: MouseEvent<HTMLButtonElement>) => {
        if (event.button !== 1) return;
        event.preventDefault();
        onFocusRow(id);
        onActivateFile(entry, "alternate");
      }}
      onClick={(event: MouseEvent<HTMLButtonElement>) => {
        if (event.button !== 0) return;
        const activation = activationFromMouse(event);
        if (activation === undefined) return;
        onFocusRow(id);
        onActivateFile(entry, activation);
      }}
      onDoubleClick={() => {
        onFocusRow(id);
        onPinFile(entry);
      }}
      onContextMenu={contextMenuHandler}
    >
      <FileTypeIcon path={entry.path} size="row" />
      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
    </button>
  );
}

const DirectoryEntryRow = memo(DirectoryEntryRowInner);

/**
 * A lazy workspace directory tree: each expanded folder shows its own loading or error/retry
 * state, ignored entries stay muted, click modifiers follow Scheme X, and right-click menus are
 * supplied by the module that owns the actions.
 */
export function DirectoryTree({
  label,
  root,
  expanded,
  listings,
  selectedPath,
  onToggle,
  onActivateFile,
  onPinFile,
  onRetry,
  renderFileMenu,
  renderDirectoryMenu,
}: DirectoryTreeProps) {
  const rows = useMemo(
    () => flattenDirectoryRows(root, expanded, listings),
    [root, expanded, listings],
  );
  const entryRows = useMemo(
    () =>
      rows.flatMap((row) =>
        row.kind === "entry"
          ? [{ id: directoryRowId(row.entry), entry: row.entry, depth: row.depth }]
          : [],
      ),
    [rows],
  );
  const [activeIdState, setActiveIdState] = useState<string | undefined>(undefined);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const [menuState, setMenuState] = useState<{
    entry: DirectoryTreeEntry;
    anchor: RowMenuAnchor;
  } | null>(null);
  const activeId =
    activeIdState !== undefined && entryRows.some((row) => row.id === activeIdState)
      ? activeIdState
      : entryRows[0]?.id;

  const setActiveId = useCallback((id: string) => {
    setActiveIdState((current) => (current === id ? current : id));
  }, []);

  const focusRow = useCallback(
    (id: string) => {
      setActiveId(id);
      requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
    },
    [setActiveId],
  );

  const registerRow = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element === null) rowRefs.current.delete(id);
    else rowRefs.current.set(id, element);
  }, []);

  const openFileMenu = useCallback((entry: DirectoryTreeEntry, anchor: RowMenuAnchor) => {
    setMenuState({ entry, anchor });
  }, []);

  const openDirectoryMenu = useCallback((entry: DirectoryTreeEntry, anchor: RowMenuAnchor) => {
    setMenuState({ entry, anchor });
  }, []);

  const closeMenu = useCallback(() => {
    setMenuState(null);
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (entryRows.length === 0) return;
    if (event.target instanceof HTMLElement && event.target !== event.currentTarget) {
      if (event.target.closest("[data-directory-tree-error]") !== null) return;
    }
    const currentIndex = Math.max(
      0,
      entryRows.findIndex((row) => row.id === activeId),
    );
    const current = entryRows[currentIndex];
    if (current === undefined) return;
    const at = (index: number) => entryRows[Math.max(0, Math.min(entryRows.length - 1, index))];
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = at(currentIndex + 1);
      if (next !== undefined) focusRow(next.id);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = at(currentIndex - 1);
      if (next !== undefined) focusRow(next.id);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      const first = entryRows[0];
      if (first !== undefined) focusRow(first.id);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      const last = entryRows[entryRows.length - 1];
      if (last !== undefined) focusRow(last.id);
      return;
    }
    if (event.key === "ArrowRight") {
      if (current.entry.kind !== "directory") return;
      event.preventDefault();
      if (!expanded.has(current.entry.path)) {
        onToggle(current.entry);
      } else {
        const currentRow = rows.findIndex(
          (row) =>
            row.kind === "entry" &&
            row.entry.path === current.entry.path &&
            row.depth === current.depth,
        );
        const child = currentRow < 0 ? undefined : rows[currentRow + 1];
        if (child?.kind === "entry" && child.depth > current.depth) {
          focusRow(directoryRowId(child.entry));
        }
      }
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (current.entry.kind === "directory" && expanded.has(current.entry.path)) {
        onToggle(current.entry);
        return;
      }
      if (current.depth === 0) return;
      let parent: (typeof entryRows)[number] | undefined;
      for (let index = currentIndex - 1; index >= 0; index -= 1) {
        const candidate = entryRows[index];
        if (
          candidate !== undefined &&
          candidate.depth === current.depth - 1 &&
          candidate.entry.kind === "directory"
        ) {
          parent = candidate;
          break;
        }
      }
      if (parent !== undefined) focusRow(parent.id);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (current.entry.kind === "directory") onToggle(current.entry);
      else onPinFile(current.entry);
    }
  };

  if (root === undefined || root.status === "loading") {
    return (
      <div
        className="flex h-full min-h-0 flex-1 items-center justify-center"
        role="status"
        aria-label="Loading files"
      >
        <Spinner />
      </div>
    );
  }
  if (root.status === "error") {
    return (
      <div
        className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-xs text-muted-foreground"
        role="alert"
      >
        <span className="min-w-0 max-w-full break-words">{root.message}</span>
        <Button variant="outline" size="xs" onClick={() => onRetry("")}>
          Retry
        </Button>
      </div>
    );
  }
  let menu: ReactNode = null;
  if (menuState !== null) {
    const { entry, anchor } = menuState;
    if (entry.kind === "directory" && renderDirectoryMenu !== undefined) {
      menu = (
        <AnchoredRowMenu
          anchor={anchor}
          label={`Directory actions for ${entry.path}`}
          onClose={closeMenu}
        >
          {renderDirectoryMenu(entry)}
        </AnchoredRowMenu>
      );
    } else if (entry.kind === "file" && renderFileMenu !== undefined) {
      menu = (
        <AnchoredRowMenu
          anchor={anchor}
          label={`File actions for ${entry.path}`}
          onClose={closeMenu}
        >
          {renderFileMenu(entry)}
        </AnchoredRowMenu>
      );
    }
  }
  return (
    <div
      role="tree"
      aria-label={label}
      className="min-h-0 flex-1 overflow-auto py-1"
      onKeyDown={onKeyDown}
    >
      {rows.map((row) => {
        if (row.kind === "truncated") {
          return (
            <div
              key={`truncated:${row.path}`}
              role="status"
              className="flex min-h-7 min-w-0 items-center pe-2 text-xs text-muted-foreground"
              style={{ paddingInlineStart: 8 + row.depth * 12 + 16 }}
            >
              <span className="min-w-0 flex-1 truncate">
                Showing the first {row.count} entries.
              </span>
            </div>
          );
        }
        if (row.kind === "error") {
          return (
            <div
              key={`error:${row.path}`}
              role="alert"
              data-directory-tree-error=""
              className="flex min-h-7 min-w-0 items-center gap-2 pe-2 text-xs text-destructive"
              style={{ paddingInlineStart: 8 + row.depth * 12 + 16 }}
            >
              <span className="min-w-0 flex-1 truncate">{row.message}</span>
              <Button variant="outline" size="xs" onClick={() => onRetry(row.path)}>
                Retry
              </Button>
            </div>
          );
        }
        const { entry, depth } = row;
        const isDirectory = entry.kind === "directory";
        const id = directoryRowId(entry);
        const open = isDirectory && expanded.has(entry.path);
        const listing = isDirectory ? listings.get(entry.path) : undefined;
        const loading =
          isDirectory && open && (listing === undefined || listing.status === "loading");
        return (
          <DirectoryEntryRow
            key={id}
            entry={entry}
            depth={depth}
            active={activeId === id}
            open={open}
            loading={loading}
            selected={!isDirectory && selectedPath === entry.path}
            onFocusRow={setActiveId}
            onRegisterRow={registerRow}
            onToggle={onToggle}
            onActivateFile={onActivateFile}
            onPinFile={onPinFile}
            onContextMenu={
              isDirectory
                ? renderDirectoryMenu === undefined
                  ? undefined
                  : openDirectoryMenu
                : renderFileMenu === undefined
                  ? undefined
                  : openFileMenu
            }
          />
        );
      })}
      {menu}
    </div>
  );
}
