import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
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
import { RowMenu } from "./row-menu.tsx";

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

  const focusRow = useCallback((id: string) => {
    setActiveIdState(id);
    requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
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

  const fileRow = (node: FileTreeFileNode<T>, row: FlatFileTreeRow<T>) => {
    const { entry } = node;
    const status = statusGlyph(entry.status);
    const selected = selectedPath === entry.path;
    const button = (
      <button
        key={node.id}
        ref={(element) => {
          if (element === null) rowRefs.current.delete(node.id);
          else rowRefs.current.set(node.id, element);
        }}
        type="button"
        role="treeitem"
        aria-selected={selected}
        aria-label={entry.path}
        tabIndex={activeId === node.id ? 0 : -1}
        data-file-tree-id={node.id}
        className={cn(
          "flex h-7 w-full min-w-0 items-center gap-1.5 pe-2 text-left text-xs outline-hidden select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          selected
            ? "bg-layer-03 text-foreground"
            : "text-muted-foreground hover:bg-hover hover:text-foreground",
        )}
        style={{ paddingInlineStart: 8 + row.depth * 12 }}
        onFocus={() => setActiveIdState(node.id)}
        onClick={() => {
          setActiveIdState(node.id);
          onSelect?.(entry);
        }}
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
    return renderMenu === undefined ? (
      button
    ) : (
      <RowMenu key={node.id} label={`File actions for ${entry.path}`} trigger={button}>
        {renderMenu(entry)}
      </RowMenu>
    );
  };

  const folderRow = (node: FileTreeFolderNode<T>, row: FlatFileTreeRow<T>) => {
    const open = !collapsed.has(node.path);
    return (
      <button
        key={node.id}
        ref={(element) => {
          if (element === null) rowRefs.current.delete(node.id);
          else rowRefs.current.set(node.id, element);
        }}
        type="button"
        role="treeitem"
        aria-expanded={open}
        tabIndex={activeId === node.id ? 0 : -1}
        data-file-tree-id={node.id}
        className="flex h-7 w-full min-w-0 items-center gap-1.5 pe-2 text-left text-xs text-muted-foreground outline-hidden select-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        style={{ paddingInlineStart: 8 + row.depth * 12 }}
        onFocus={() => setActiveIdState(node.id)}
        onClick={() => {
          setActiveIdState(node.id);
          toggleFolder(node.path);
        }}
      >
        <DisclosureIcon open={open} size="row" />
        <Icon name="folder" size="row" />
        <span className="min-w-0 flex-1 truncate">{node.name}</span>
      </button>
    );
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-canvas">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border px-2">
        <span className="min-w-0 flex-1 truncate text-xs font-label text-foreground">{label}</span>
        <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
          {entries.length}
        </span>
        <IconButton
          label={allCollapsed ? "Expand all folders" : "Collapse all folders"}
          icon={allCollapsed ? "expand-all" : "collapse-all"}
          size="icon-sm"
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
          row.node.kind === "folder" ? folderRow(row.node, row) : fileRow(row.node, row),
        )}
      </div>
    </div>
  );
}

/** Memoized so parent state changes that leave the tree props untouched skip every row. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- memo erases the generic call signature while keeping the same component at runtime.
export const FileTree = memo(FileTreeView) as typeof FileTreeView;
