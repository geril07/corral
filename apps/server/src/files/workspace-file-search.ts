import {
  FILE_SEARCH_LIMIT_MAX,
  type FileSearchEntry,
  type FileSearchOutput,
} from "@corral/protocol/rpc";
import { AsyncFzf, Fzf, type FzfResultItem } from "fzf";
import * as fzfRuntimeModule from "fzf";
import { readdir, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { gitRead } from "../git/git.ts";
import { isInside } from "./file-access.ts";

export const FILE_SEARCH_LIMIT_DEFAULT = 50;

const MAX_ENTRIES = 25_000;
const MAX_CACHED_ROOTS = 16;
const IDLE_TTL_MS = 60_000;
const ASYNC_THRESHOLD = 15_000;
const VALIDATE_BATCH = 64;

interface FzfRuntime {
  readonly extendedMatch: (query: string) => FzfResultItem<FileSearchEntry>[];
  readonly asyncExtendedMatch: (
    query: string,
    token: { cancelled: boolean },
  ) => Promise<FzfResultItem<FileSearchEntry>[]>;
  readonly byLengthAsc: (
    left: FzfResultItem<FileSearchEntry>,
    right: FzfResultItem<FileSearchEntry>,
    selector: (entry: FileSearchEntry) => string,
  ) => number;
  readonly byStartAsc: (
    left: FzfResultItem<FileSearchEntry>,
    right: FzfResultItem<FileSearchEntry>,
  ) => number;
}

// fzf 0.5.2's declarations use extensionless relative imports, so NodeNext exposes only the
// classes; the matchers and tiebreakers are present on the runtime module.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the runtime exports omit declarations
const fzfRuntime = fzfRuntimeModule as unknown as FzfRuntime;

export interface WorkspaceFileSearchOptions {
  /** Indexed paths kept per workspace before the enumeration is marked truncated. */
  readonly maxEntries?: number | undefined;
  /** Resolved workspace roots kept in the LRU. */
  readonly maxCachedRoots?: number | undefined;
  /** How long an unused root's index stays cached. */
  readonly idleTtlMs?: number | undefined;
  /** Entry count at which matching moves to the chunked AsyncFzf finder. */
  readonly asyncThreshold?: number | undefined;
  /** Test seam for expiry. */
  readonly now?: (() => number) | undefined;
}

interface Discovery {
  readonly entries: FileSearchEntry[];
  readonly truncated: boolean;
}

type CompiledFinder =
  | { readonly kind: "sync"; readonly finder: Fzf<FileSearchEntry[]> }
  | {
      readonly kind: "async";
      readonly finder: AsyncFzf<FileSearchEntry[]>;
      chain: Promise<void>;
    };

interface IndexedWorkspace extends Discovery {
  readonly finder: CompiledFinder | null;
}

interface CachedWorkspace {
  readonly index: IndexedWorkspace;
  lastUsedAt: number;
}

interface BuildingEntry {
  readonly epoch: number;
  readonly promise: Promise<IndexedWorkspace>;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return FILE_SEARCH_LIMIT_DEFAULT;
  return Math.max(1, Math.min(FILE_SEARCH_LIMIT_MAX, Math.floor(limit)));
}

/** Leading trigger and path prefixes are syntax, not part of the FZF query. */
export function normalizeFileSearchQuery(raw: string): string {
  let query = raw.trim();
  for (;;) {
    const before = query;
    if (query.startsWith("@")) query = query.slice(1);
    else if (query.startsWith("./")) query = query.slice(2);
    else if (query.startsWith("/")) query = query.slice(1);
    else break;
    query = query.trimStart();
    if (query === before) break;
  }
  return query.trim();
}

function normalizeRelative(raw: string): string {
  const withSlashes = sep === "\\" ? raw.replaceAll("\\", "/") : raw;
  return withSlashes.replace(/^\.\//, "");
}

function compileIndex(discovery: Discovery, asyncThreshold: number): IndexedWorkspace {
  if (discovery.entries.length === 0) return { ...discovery, finder: null };
  const options = {
    selector: (entry: FileSearchEntry) => entry.path,
    forward: false,
    tiebreakers: [fzfRuntime.byLengthAsc, fzfRuntime.byStartAsc],
    limit: FILE_SEARCH_LIMIT_MAX + 1,
  };
  if (discovery.entries.length > asyncThreshold) {
    const finder = new AsyncFzf(discovery.entries, {
      ...options,
      match: fzfRuntime.asyncExtendedMatch,
      fuzzy: "v1",
    });
    return { ...discovery, finder: { kind: "async", finder, chain: Promise.resolve() } };
  }
  const finder = new Fzf(discovery.entries, {
    ...options,
    match: fzfRuntime.extendedMatch,
  });
  return { ...discovery, finder: { kind: "sync", finder } };
}

/**
 * Enumerates and ranks a workspace's files for the composer's `@` menu. Git checkouts honor
 * `.gitignore` and `.git/info/exclude` through `git ls-files`; other directories use a bounded
 * walk. Every returned path is resolved through `realpath` and must stay inside the workspace's
 * real root, so a symlink cannot point search results outside it.
 */
export class WorkspaceFileSearch {
  readonly #maxEntries: number;
  readonly #maxCachedRoots: number;
  readonly #idleTtlMs: number;
  readonly #asyncThreshold: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CachedWorkspace>();
  readonly #building = new Map<string, BuildingEntry>();
  #epoch = 0;

  constructor(options: WorkspaceFileSearchOptions = {}) {
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_ENTRIES));
    this.#maxCachedRoots = Math.max(1, Math.floor(options.maxCachedRoots ?? MAX_CACHED_ROOTS));
    this.#idleTtlMs = Math.max(0, options.idleTtlMs ?? IDLE_TTL_MS);
    this.#asyncThreshold = Math.max(0, Math.floor(options.asyncThreshold ?? ASYNC_THRESHOLD));
    this.#now = options.now ?? Date.now;
  }

  async search(rootPath: string, rawQuery: string, limit?: number): Promise<FileSearchOutput> {
    const boundedLimit = clampLimit(limit);
    const root = await this.#realRoot(rootPath);
    if (root === undefined) return { entries: [], truncated: false };
    const index = await this.#indexFor(root, this.#now());
    if (index.entries.length === 0) return { entries: index.entries, truncated: index.truncated };
    const query = normalizeFileSearchQuery(rawQuery);
    if (query.length === 0) {
      return {
        entries: index.entries.slice(0, boundedLimit),
        truncated: index.truncated || index.entries.length > boundedLimit,
      };
    }
    if (index.finder === null) return { entries: [], truncated: false };
    const results = await this.#find(index.finder, query);
    return {
      entries: results.slice(0, boundedLimit).map((result) => result.item),
      truncated: index.truncated || results.length > boundedLimit,
    };
  }

  /** Drops one root's indexed listing, or every root's when omitted. */
  async invalidate(rootPath?: string): Promise<void> {
    this.#epoch += 1;
    if (rootPath === undefined) {
      this.#cache.clear();
      this.#building.clear();
      return;
    }
    const keys = new Set([resolve(rootPath)]);
    try {
      keys.add(await realpath(rootPath));
    } catch {
      // A removed root has no real path; its lexical key still identifies the old entry.
    }
    for (const key of keys) {
      this.#cache.delete(key);
      this.#building.delete(key);
    }
  }

  async #realRoot(rootPath: string): Promise<string | undefined> {
    try {
      const root = await realpath(rootPath);
      return (await stat(root)).isDirectory() ? root : undefined;
    } catch {
      return undefined;
    }
  }

  async #indexFor(root: string, now: number): Promise<IndexedWorkspace> {
    const cached = this.#cache.get(root);
    if (cached !== undefined) {
      if (now - cached.lastUsedAt > this.#idleTtlMs) this.#cache.delete(root);
      else {
        cached.lastUsedAt = now;
        this.#cache.delete(root);
        this.#cache.set(root, cached);
        return cached.index;
      }
    }
    const epoch = this.#epoch;
    const pending = this.#building.get(root);
    const entry =
      pending !== undefined && pending.epoch === epoch ? pending : this.#startBuild(root, epoch);
    const index = await entry.promise;
    if (this.#epoch === epoch) this.#store(root, index, now);
    return index;
  }

  #startBuild(root: string, epoch: number): BuildingEntry {
    const promise = this.#discover(root).then(
      (discovery) => compileIndex(discovery, this.#asyncThreshold),
      () => compileIndex({ entries: [], truncated: false }, this.#asyncThreshold),
    );
    const entry: BuildingEntry = { epoch, promise };
    this.#building.set(root, entry);
    void promise
      .finally(() => {
        if (this.#building.get(root) === entry) this.#building.delete(root);
      })
      .catch(() => undefined);
    return entry;
  }

  #store(root: string, index: IndexedWorkspace, now: number): void {
    this.#cache.delete(root);
    this.#cache.set(root, { index, lastUsedAt: now });
    while (this.#cache.size > this.#maxCachedRoots) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      this.#cache.delete(oldest);
    }
  }

  async #discover(root: string): Promise<Discovery> {
    try {
      return await this.#enumerateGit(root);
    } catch {
      return this.#enumerateWalk(root);
    }
  }

  async #enumerateGit(root: string): Promise<Discovery> {
    const output = await gitRead(root, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
    ]);
    const rawPaths = output.split("\0").filter((path) => path.length > 0);
    const entries: FileSearchEntry[] = [];
    let truncated = false;
    for (let offset = 0; offset < rawPaths.length && !truncated; offset += VALIDATE_BATCH) {
      const batch = rawPaths.slice(offset, offset + VALIDATE_BATCH);
      const validated = await Promise.all(batch.map((path) => this.#validate(root, path)));
      for (const entry of validated) {
        if (entry === null) continue;
        if (entries.length >= this.#maxEntries) {
          truncated = true;
          break;
        }
        entries.push(entry);
      }
    }
    return { entries, truncated };
  }

  async #enumerateWalk(root: string): Promise<Discovery> {
    const entries: FileSearchEntry[] = [];
    let truncated = false;
    const pending = [""];
    while (pending.length > 0 && !truncated) {
      const relDir = pending.pop() ?? "";
      const absoluteDir = relDir === "" ? root : resolve(root, ...relDir.split("/"));
      let dirents;
      try {
        dirents = await readdir(absoluteDir, { withFileTypes: true });
      } catch {
        continue;
      }
      dirents.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
      for (const dirent of dirents) {
        // Non-repositories still skip the VCS store and the dependency tree, matching Git's
        // untracked-directory defaults without scanning either.
        if (dirent.name === ".git" || dirent.name === "node_modules") continue;
        const relativePath = relDir === "" ? dirent.name : `${relDir}/${dirent.name}`;
        if (dirent.isDirectory()) {
          pending.push(relativePath);
          continue;
        }
        if (!dirent.isFile() && !dirent.isSymbolicLink()) continue;
        const entry = await this.#validate(root, relativePath);
        if (entry === null || entry.kind !== "file") continue;
        if (entries.length >= this.#maxEntries) {
          truncated = true;
          break;
        }
        entries.push(entry);
      }
    }
    entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    return { entries, truncated };
  }

  async #validate(root: string, rawPath: string): Promise<FileSearchEntry | null> {
    const normalized = normalizeRelative(rawPath);
    if (normalized.length === 0) return null;
    const segments = normalized.split("/");
    if (
      segments.some(
        (segment) => segment === "" || segment === "." || segment === ".." || segment === ".git",
      )
    ) {
      return null;
    }
    const absolute = resolve(root, ...segments);
    if (!isInside(root, absolute)) return null;
    let real: string;
    try {
      real = await realpath(absolute);
    } catch {
      return null;
    }
    if (!isInside(root, real)) return null;
    let info;
    try {
      info = await stat(real);
    } catch {
      return null;
    }
    if (!info.isFile() && !info.isDirectory()) return null;
    const name = segments[segments.length - 1];
    if (name === undefined || name.length === 0) return null;
    return {
      path: normalized,
      name,
      kind: info.isDirectory() ? "directory" : "file",
    };
  }

  async #find(finder: CompiledFinder, query: string): Promise<FzfResultItem<FileSearchEntry>[]> {
    if (finder.kind === "sync") return finder.finder.find(query);
    const run = finder.chain.then(() => finder.finder.find(query));
    finder.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
