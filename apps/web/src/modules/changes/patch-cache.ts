import type { DiffPatchParseResult } from "../../common/ui/index.ts";

export const PATCH_CACHE_MAX_FILES = 32;
export const PATCH_CACHE_MAX_BYTES = 16 * 1024 * 1024;

export interface ParsedPatchCacheEntry {
  readonly source: string;
  readonly parsed: DiffPatchParseResult;
  readonly bytes: number;
}

export function patchTextBytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * One comparison scope's parsed patches. Evicts the least recently used unpinned file when either
 * the file count or the byte budget would be exceeded; a single patch larger than the budget is not
 * stored.
 */
export class ParsedPatchCache {
  readonly scopeKey: string;
  readonly maxFiles: number;
  readonly maxBytes: number;
  #entries = new Map<string, ParsedPatchCacheEntry>();
  #bytes = 0;

  constructor(scopeKey: string, options: { maxFiles?: number; maxBytes?: number } = {}) {
    this.scopeKey = scopeKey;
    this.maxFiles = options.maxFiles ?? PATCH_CACHE_MAX_FILES;
    this.maxBytes = options.maxBytes ?? PATCH_CACHE_MAX_BYTES;
  }

  get size(): number {
    return this.#entries.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get(path: string): ParsedPatchCacheEntry | undefined {
    const entry = this.#entries.get(path);
    if (entry === undefined) return undefined;
    this.#entries.delete(path);
    this.#entries.set(path, entry);
    return entry;
  }

  /** Stores one parsed patch and returns the keys evicted to stay within the limits. */
  set(
    path: string,
    source: string,
    parsed: DiffPatchParseResult,
    bytes: number,
    isPinned?: (path: string) => boolean,
  ): string[] {
    if (bytes > this.maxBytes) return [];
    const previous = this.#entries.get(path);
    if (previous !== undefined) {
      this.#entries.delete(path);
      this.#bytes -= previous.bytes;
    }
    this.#entries.set(path, { source, parsed, bytes });
    this.#bytes += bytes;
    return this.#evictOverflow(isPinned, []);
  }

  /** Drops unpinned entries that exceed either limit, keeping pinned entries until they are released. */
  prune(isPinned?: (path: string) => boolean): string[] {
    return this.#evictOverflow(isPinned, []);
  }

  #evictOverflow(isPinned: ((path: string) => boolean) | undefined, evicted: string[]): string[] {
    while (this.#entries.size > this.maxFiles || this.#bytes > this.maxBytes) {
      let victim: [string, ParsedPatchCacheEntry] | undefined;
      for (const candidate of this.#entries) {
        if (isPinned?.(candidate[0]) === true) continue;
        victim = candidate;
        break;
      }
      if (victim === undefined) break;
      this.#entries.delete(victim[0]);
      this.#bytes -= victim[1].bytes;
      evicted.push(victim[0]);
    }
    return evicted;
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}
