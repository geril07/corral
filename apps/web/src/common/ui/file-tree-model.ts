export interface FileTreeEntry {
  readonly path: string;
  readonly status?: string | null | undefined;
  readonly additions?: number | undefined;
  readonly deletions?: number | undefined;
  readonly note?: string | null | undefined;
}

export interface FileTreeFolderNode<T extends FileTreeEntry = FileTreeEntry> {
  readonly kind: "folder";
  readonly id: string;
  readonly name: string;
  /** The workspace-relative folder path, also the key used by the collapsed set. */
  readonly path: string;
  readonly children: readonly FileTreeNode<T>[];
}

export interface FileTreeFileNode<T extends FileTreeEntry = FileTreeEntry> {
  readonly kind: "file";
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly entry: T;
}

export type FileTreeNode<T extends FileTreeEntry = FileTreeEntry> =
  | FileTreeFolderNode<T>
  | FileTreeFileNode<T>;

export interface FlatFileTreeRow<T extends FileTreeEntry = FileTreeEntry> {
  readonly node: FileTreeNode<T>;
  readonly depth: number;
  readonly parentFolder: string | undefined;
}

interface MutableFolder<T extends FileTreeEntry> {
  readonly name: string;
  readonly path: string;
  readonly children: Map<string, MutableFolder<T> | FileTreeFileNode<T>>;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Groups workspace paths into a directory hierarchy. Paths are split on `/`; each level lists
 * folders before files, both in stable name order.
 */
export function buildFileTree<T extends FileTreeEntry>(
  entries: readonly T[],
): readonly FileTreeNode<T>[] {
  const roots = new Map<string, MutableFolder<T> | FileTreeFileNode<T>>();
  const ordered = entries.toSorted((a, b) => compareNames(a.path, b.path));

  for (const entry of ordered) {
    const segments = entry.path.split("/").filter((segment) => segment !== "");
    if (segments.length === 0) continue;
    let current = roots;
    let folderPath = "";
    for (let index = 0; index < segments.length; index += 1) {
      const name = segments[index]!;
      const isLeaf = index === segments.length - 1;
      const nextPath = folderPath === "" ? name : `${folderPath}/${name}`;
      if (isLeaf) {
        current.set(`file:${nextPath}`, {
          kind: "file",
          id: `file:${nextPath}`,
          name,
          path: entry.path,
          entry,
        });
        continue;
      }
      let folder = current.get(`folder:${nextPath}`);
      if (folder === undefined || !("children" in folder)) {
        folder = { name, path: nextPath, children: new Map() } satisfies MutableFolder<T>;
        current.set(`folder:${nextPath}`, folder);
      }
      current = folder.children;
      folderPath = nextPath;
    }
  }

  return materialize(roots);
}

function materialize<T extends FileTreeEntry>(
  nodes: Map<string, MutableFolder<T> | FileTreeFileNode<T>>,
): readonly FileTreeNode<T>[] {
  const folders: FileTreeFolderNode<T>[] = [];
  const files: FileTreeFileNode<T>[] = [];
  for (const node of nodes.values()) {
    if ("entry" in node) {
      files.push(node);
      continue;
    }
    folders.push({
      kind: "folder",
      id: `folder:${node.path}`,
      name: node.name,
      path: node.path,
      children: materialize(node.children),
    });
  }
  folders.sort((a, b) => compareNames(a.name, b.name));
  files.sort((a, b) => compareNames(a.name, b.name));
  return [...folders, ...files];
}

/** Every folder path in the tree, in depth-first order. */
export function collectFolderPaths<T extends FileTreeEntry>(
  nodes: readonly FileTreeNode<T>[],
): readonly string[] {
  const paths: string[] = [];
  const visit = (list: readonly FileTreeNode<T>[]) => {
    for (const node of list) {
      if (node.kind !== "folder") continue;
      paths.push(node.path);
      visit(node.children);
    }
  };
  visit(nodes);
  return paths;
}

/** The visible rows in depth-first order, skipping children of collapsed folders. */
export function flattenFileTree<T extends FileTreeEntry>(
  nodes: readonly FileTreeNode<T>[],
  collapsed: ReadonlySet<string>,
): readonly FlatFileTreeRow<T>[] {
  const rows: FlatFileTreeRow<T>[] = [];
  const visit = (
    list: readonly FileTreeNode<T>[],
    depth: number,
    parentFolder: string | undefined,
  ) => {
    for (const node of list) {
      rows.push({ node, depth, parentFolder });
      if (node.kind !== "folder" || collapsed.has(node.path)) continue;
      visit(node.children, depth + 1, node.path);
    }
  };
  visit(nodes, 0, undefined);
  return rows;
}
