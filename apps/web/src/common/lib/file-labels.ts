export interface LabeledPath {
  readonly id: string;
  readonly path: string;
}

/**
 * Disambiguates entries that share a basename with as many trailing path segments as needed
 * (`a/index.ts`, `b/index.ts`). An entry with a unique basename keeps its basename alone.
 */
export function labelPathsByBasename(entries: readonly LabeledPath[]): ReadonlyMap<string, string> {
  const byBasename = new Map<string, { id: string; segments: string[] }[]>();
  for (const entry of entries) {
    const segments = entry.path.split("/");
    const basename = segments[segments.length - 1] ?? entry.path;
    const bucket = byBasename.get(basename) ?? [];
    bucket.push({ id: entry.id, segments });
    byBasename.set(basename, bucket);
  }
  const labels = new Map<string, string>();
  for (const [basename, bucket] of byBasename) {
    if (bucket.length === 1) {
      labels.set(bucket[0]!.id, basename);
      continue;
    }
    const depths = new Map(bucket.map((entry) => [entry.id, 0]));
    for (let guard = 0; guard < 32; guard += 1) {
      const byLabel = new Map<string, { id: string; segments: string[] }[]>();
      for (const entry of bucket) {
        const depth = Math.min(depths.get(entry.id) ?? 0, entry.segments.length - 1);
        const label = entry.segments.slice(entry.segments.length - 1 - depth).join("/");
        const group = byLabel.get(label) ?? [];
        group.push(entry);
        byLabel.set(label, group);
      }
      let deepened = false;
      for (const group of byLabel.values()) {
        if (group.length < 2) continue;
        for (const entry of group) {
          const depth = depths.get(entry.id) ?? 0;
          if (depth < entry.segments.length - 1) {
            depths.set(entry.id, depth + 1);
            deepened = true;
          }
        }
      }
      if (!deepened) break;
    }
    for (const entry of bucket) {
      const depth = Math.min(depths.get(entry.id) ?? 0, entry.segments.length - 1);
      labels.set(entry.id, entry.segments.slice(entry.segments.length - 1 - depth).join("/"));
    }
  }
  return labels;
}
