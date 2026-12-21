import { describe, expect, test } from "vite-plus/test";
import { PATCH_CACHE_MAX_BYTES, PATCH_CACHE_MAX_FILES, ParsedPatchCache } from "./patch-cache.ts";

const parsed = { kind: "raw" as const };

describe("parsed patch LRU cache", () => {
  test("evicts the least recently used file past the 32-file limit and reports evictions", () => {
    const cache = new ParsedPatchCache("scope");
    for (let index = 0; index < PATCH_CACHE_MAX_FILES; index += 1) {
      expect(cache.set(`f${index}`, `source-${index}`, parsed, 1)).toEqual([]);
    }
    expect(cache.size).toBe(32);
    expect(cache.get("f0")?.source).toBe("source-0");
    expect(cache.set("f0", "source-0", parsed, 1)).toEqual([]);
    expect(cache.set("new", "source-new", parsed, 1)).toEqual(["f1"]);
    expect(cache.size).toBe(32);
    expect(cache.get("f1")).toBeUndefined();
    expect(cache.get("f0")?.source).toBe("source-0");
  });

  test("evicts by the byte budget and reports the keys it dropped", () => {
    const cache = new ParsedPatchCache("scope", { maxBytes: 10 });
    expect(cache.set("a", "a", parsed, 6)).toEqual([]);
    expect(cache.set("b", "b", parsed, 5)).toEqual(["a"]);
    expect(cache.bytes).toBe(5);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")?.source).toBe("b");
    expect(cache.set("huge", "huge", parsed, 11)).toEqual([]);
    expect(cache.get("huge")).toBeUndefined();
    expect(cache.get("b")?.source).toBe("b");
    expect(PATCH_CACHE_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  test("reset clears the cache for a new scope", () => {
    const cache = new ParsedPatchCache("t|1|branch:");
    cache.set("a", "a", parsed, 4);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  test("skips pinned keys during eviction and releases them through prune once unpinned", () => {
    const cache = new ParsedPatchCache("scope", { maxFiles: 2 });
    const pinned = new Set<string>(["a"]);
    const isPinned = (path: string) => pinned.has(path);

    expect(cache.set("a", "a", parsed, 1, isPinned)).toEqual([]);
    expect(cache.set("b", "b", parsed, 1, isPinned)).toEqual([]);
    // `a` is the oldest entry, but eviction skips it for the unpinned `b`.
    expect(cache.set("c", "c", parsed, 1, isPinned)).toEqual(["b"]);
    expect(cache.get("a")?.source).toBe("a");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")?.source).toBe("c");

    // A temporary spike stays while every entry is pinned.
    pinned.add("c");
    pinned.add("d");
    expect(cache.set("d", "d", parsed, 1, isPinned)).toEqual([]);
    expect(cache.size).toBe(3);
    expect(cache.bytes).toBe(3);
    expect(cache.prune(isPinned)).toEqual([]);

    pinned.delete("a");
    expect(cache.prune(isPinned)).toEqual(["a"]);
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(2);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("c")?.source).toBe("c");
    expect(cache.get("d")?.source).toBe("d");
  });

  test("prune releases pinned entries after they leave the viewport", () => {
    const cache = new ParsedPatchCache("scope", { maxFiles: 2 });
    const pinned = new Set(["a", "b", "c"]);
    const isPinned = (path: string) => pinned.has(path);
    expect(cache.set("a", "a", parsed, 1, isPinned)).toEqual([]);
    expect(cache.set("b", "b", parsed, 1, isPinned)).toEqual([]);
    expect(cache.set("c", "c", parsed, 1, isPinned)).toEqual([]);
    expect(cache.size).toBe(3);
    expect(cache.prune(isPinned)).toEqual([]);
    pinned.delete("b");
    expect(cache.prune(isPinned)).toEqual(["b"]);
    expect(cache.size).toBe(2);
    expect(cache.get("a")?.source).toBe("a");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")?.source).toBe("c");
  });

  test("pinned keys with the byte budget are evicted only after they are unpinned", () => {
    const cache = new ParsedPatchCache("scope", { maxBytes: 10 });
    const pinned = new Set(["a"]);
    const isPinned = (path: string) => pinned.has(path);
    expect(cache.set("a", "a", parsed, 6, isPinned)).toEqual([]);
    // Unpinned `b` is dropped instead of pinned `a`.
    expect(cache.set("b", "b", parsed, 5, isPinned)).toEqual(["b"]);
    expect(cache.bytes).toBe(6);
    expect(cache.get("a")?.source).toBe("a");
    expect(cache.get("b")).toBeUndefined();

    // With both pinned the cache temporarily exceeds the byte budget.
    pinned.add("b");
    expect(cache.set("b", "b", parsed, 5, isPinned)).toEqual([]);
    expect(cache.bytes).toBe(11);
    expect(cache.prune(isPinned)).toEqual([]);

    pinned.delete("a");
    expect(cache.prune(isPinned)).toEqual(["a"]);
    expect(cache.bytes).toBe(5);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")?.source).toBe("b");
  });
});
