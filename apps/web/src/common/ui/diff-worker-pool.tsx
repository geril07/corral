import { WorkerPoolContext } from "@pierre/diffs/react";
import {
  WorkerPoolManager,
  type WorkerInitializationRenderOptions,
  type WorkerPoolOptions,
} from "@pierre/diffs/worker";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useDarkTheme } from "./diff-theme.ts";

const IDLE_TERMINATION_MS = 120_000;
const POOL_SIZE_MIN = 2;
const POOL_SIZE_MAX = 6;
const TOTAL_AST_LRU_CACHE_SIZE = 240;
const TOKENIZE_MAX_LINE_LENGTH = 1000;
const LIGHT_THEME = "pierre-light";
const DARK_THEME = "pierre-dark";

function poolSize(): number {
  const cores = typeof navigator === "undefined" ? 4 : (navigator.hardwareConcurrency ?? 4);
  return Math.min(POOL_SIZE_MAX, Math.max(POOL_SIZE_MIN, Math.floor(cores / 2)));
}

const POOL_OPTIONS: WorkerPoolOptions = {
  workerFactory: () =>
    new Worker(new URL("@pierre/diffs/worker/worker.js", import.meta.url), { type: "module" }),
  poolSize: poolSize(),
  totalASTLRUCacheSize: TOTAL_AST_LRU_CACHE_SIZE,
};

function highlighterOptions(theme: string): WorkerInitializationRenderOptions {
  return {
    theme,
    tokenizeMaxLineLength: TOKENIZE_MAX_LINE_LENGTH,
    lineDiffType: "none",
    useTokenTransformer: true,
    preferredHighlighter: "highlights",
  };
}

let sharedPool: WorkerPoolManager | undefined;
let activeConsumers = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function ensurePool(theme: string): WorkerPoolManager | undefined {
  if (typeof window === "undefined") return undefined;
  sharedPool ??= new WorkerPoolManager(POOL_OPTIONS, highlighterOptions(theme));
  return sharedPool;
}

function acquirePool(theme: string): WorkerPoolManager | undefined {
  if (typeof window === "undefined") return undefined;
  activeConsumers += 1;
  if (idleTimer !== undefined) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  return ensurePool(theme);
}

function releasePool(): void {
  activeConsumers = Math.max(0, activeConsumers - 1);
  if (activeConsumers > 0 || sharedPool === undefined) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (activeConsumers > 0) return;
    sharedPool?.terminate();
    sharedPool = undefined;
  }, IDLE_TERMINATION_MS);
}

/**
 * Shared worker pool for the virtualized diff viewer. The library's own React provider terminates
 * its singleton on the last unmount; this provider keeps one manager across views, updates its
 * render options on theme changes and leaves it alive for an idle window before terminating.
 */
export function DiffWorkerPoolProvider({ children }: { children: ReactNode }) {
  const dark = useDarkTheme();
  const theme = dark ? DARK_THEME : LIGHT_THEME;
  const initialThemeRef = useRef(theme);
  // Creating the pool does not touch the consumer count: StrictMode renders twice before effects,
  // so only the mount effect may acquire and release a reference.
  const [pool, setPool] = useState<WorkerPoolManager | undefined>(() => ensurePool(theme));

  useEffect(() => {
    const acquired = acquirePool(initialThemeRef.current);
    setPool((current) => (current === acquired ? current : acquired));
    return () => releasePool();
  }, []);

  useEffect(() => {
    if (pool === undefined) return;
    let cancelled = false;
    void (async () => {
      const current = pool.getDiffRenderOptions();
      if (current.theme === theme) return;
      // Worker startup resolves themes for the initial theme; wait for it before changing
      // options so a worker never receives a render theme it has not seeded.
      await pool.initialize();
      if (cancelled) return;
      const latest = pool.getDiffRenderOptions();
      if (latest.theme === theme) return;
      await pool.setRenderOptions({ ...latest, theme });
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [pool, theme]);

  if (pool === undefined) return <>{children}</>;
  return <WorkerPoolContext.Provider value={pool}>{children}</WorkerPoolContext.Provider>;
}
