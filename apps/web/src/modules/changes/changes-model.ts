import type { ChangesCompare } from "@corral/protocol/rpc";

export const AUTO_COLLAPSE_FILE_LIMIT = 10;
export const AUTO_COLLAPSE_LINE_LIMIT = 1500;
export const PATCH_BATCH_SIZE = 4;

export interface ChangeCounts {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
}

/**
 * Large diffs open collapsed so the first frame renders only headers: more than ten files or more
 * than 1500 changed lines total.
 */
export function shouldAutoCollapse(
  files: readonly { readonly additions: number; readonly deletions: number }[],
): boolean {
  if (files.length > AUTO_COLLAPSE_FILE_LIMIT) return true;
  let total = 0;
  for (const file of files) total += file.additions + file.deletions;
  return total > AUTO_COLLAPSE_LINE_LIMIT;
}

export function initialExpandedPaths(
  files: readonly {
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
  }[],
): ReadonlySet<string> {
  return shouldAutoCollapse(files) ? new Set() : new Set(files.map((file) => file.path));
}

export function compareKey(compare: ChangesCompare | undefined): string {
  if (compare === undefined) return "default";
  if (compare.kind === "uncommitted") return "uncommitted";
  if (compare.kind === "branch") return `branch:${compare.baseRef ?? ""}`;
  return `refs:${compare.baseRef}:${compare.headRef}`;
}

export function scopeKeyFor(
  taskId: string,
  workspaceRevision: number,
  compare: ChangesCompare | undefined,
): string {
  return `${taskId}|${workspaceRevision}|${compareKey(compare)}`;
}

export interface ConcurrencyLimiter {
  run<T>(task: () => Promise<T>): Promise<T>;
  readonly active: number;
  readonly queued: number;
}

/** Bounds concurrent async work; queued tasks start in FIFO order as active work settles. */
export function createConcurrencyLimiter(limit: number): ConcurrencyLimiter {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("Concurrency limit must be a positive integer");
  }
  let active = 0;
  const queue: (() => void)[] = [];

  const schedule = () => {
    while (active < limit && queue.length > 0) {
      const start = queue.shift();
      if (start === undefined) return;
      active += 1;
      start();
    }
  };

  return {
    get active() {
      return active;
    },
    get queued() {
      return queue.length;
    },
    run<T>(task: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const execute = () => {
          Promise.resolve()
            .then(task)
            .then(resolve, reject)
            .finally(() => {
              active -= 1;
              schedule();
            });
        };
        if (active < limit) {
          active += 1;
          execute();
        } else {
          queue.push(execute);
        }
      });
    },
  };
}
