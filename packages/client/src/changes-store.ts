import type {
  ChangeDiff,
  ChangesCompare,
  ChangesRefsOutput,
  TaskChanges,
} from "@corral/protocol/rpc";
import type { ConnectionState } from "./connection-state.ts";
import { Store, type ReadableStore } from "./store.ts";

export interface ChangesState {
  /** False until the server's first list arrives; until then the tab shows skeletons. */
  loaded: boolean;
  /** Each task's last read model, by task id; a task missing here has nothing read yet. */
  byTask: ReadonlyMap<string, TaskChanges>;
  /**
   * The server refused `changes.watch`: a daemon from before this procedure existed has no
   * changes read model. The tab says so instead of showing an empty task as if it were clean.
   */
  failed: boolean;
}

/**
 * What the store needs from the client's connection: the socket state it follows and the
 * `changes.*` RPC calls it makes. `CorralClient` builds it from the RPC connection; a test can
 * answer without one.
 */
export interface ChangesSource {
  readonly state: ReadableStore<ConnectionState>;
  watch(): Promise<AsyncIterable<readonly TaskChanges[]>>;
  files(input: { id: string; compare?: ChangesCompare | undefined }): Promise<TaskChanges>;
  diff(input: {
    taskId: string;
    workspaceRevision: number;
    path: string;
    compare?: ChangesCompare | undefined;
  }): Promise<ChangeDiff>;
  refs?(input: { taskId: string; workspaceRevision: number }): Promise<ChangesRefsOutput>;
}

export interface ChangesStore extends ReadableStore<ChangesState> {
  /** Recomputed one task now: a tab becoming current, or a window regaining focus. */
  refresh(taskId: string): Promise<void>;
  /**
   * Reads one task's changes under an optional comparison. When `compare` is provided, returns the
   * result directly without overwriting the watched default snapshot in `byTask`; when omitted,
   * refreshes and merges the default snapshot.
   */
  files(taskId: string, compare?: ChangesCompare): Promise<TaskChanges>;
  /** One file's unified diff under the task's current base or an explicit comparison. */
  diff(
    taskId: string,
    path: string,
    compare?: ChangesCompare,
    workspaceRevision?: number,
  ): Promise<ChangeDiff>;
  /** Checked-out branch, default base, and local/remote branches of a task's Git repository. */
  refs(taskId: string, workspaceRevision?: number): Promise<ChangesRefsOutput>;
  close(): void;
}

/**
 * Follows `changes.watch` (one read model per task, recomputed by the server when an agent's tool
 * call may have touched a workspace) and keeps the snapshot of each task by id. `refresh` is the
 * pull the watch cannot cover: an edit made outside Corral; it merges its answer in so the sidebar
 * and the header counts move with the tab.
 */
export function createChangesStore(source: ChangesSource): ChangesStore {
  const store = new Store<ChangesState>({ loaded: false, byTask: new Map(), failed: false });
  let watching: object | undefined;

  const merge = (
    snapshots: readonly TaskChanges[],
    options: { loaded: boolean; failed: boolean },
  ) => {
    store.set({
      loaded: options.loaded,
      failed: options.failed,
      byTask: new Map(snapshots.map((snapshot) => [snapshot.taskId, snapshot])),
    });
  };

  /** One refreshed task in place of its entry; every other entry stays as the watch left it. */
  const mergeOne = (snapshot: TaskChanges) => {
    const current = store.getSnapshot();
    const byTask = new Map(current.byTask);
    byTask.set(snapshot.taskId, snapshot);
    store.set({ loaded: true, failed: current.failed, byTask });
  };

  async function follow(token: object) {
    try {
      for await (const snapshots of await source.watch()) {
        if (watching !== token) return;
        merge(snapshots, { loaded: true, failed: false });
      }
    } catch (error) {
      // Any refusal is "this server does not give us changes" until a watch yields again: a daemon
      // from before C4 has no such procedure, and a dropped socket restarts the watch with the
      // next connection. Matching on the error's text was brittle; the state is what matters.
      if (watching !== token) return;
      console.error("changes.watch failed", error);
      store.set({ loaded: true, failed: true, byTask: store.getSnapshot().byTask });
    }
  }

  const sync = () => {
    const connected = source.state.getSnapshot().status === "connected";
    if (connected && watching === undefined) {
      watching = {};
      void follow(watching);
    } else if (!connected) {
      watching = undefined;
    }
  };
  const unsubscribe = source.state.subscribe(sync);
  sync();

  const resolveRevision = async (taskId: string): Promise<number> => {
    const cached = store.getSnapshot().byTask.get(taskId);
    if (cached !== undefined) return cached.workspaceRevision;
    const snapshot = await source.files({ id: taskId });
    mergeOne(snapshot);
    return snapshot.workspaceRevision;
  };

  return {
    subscribe: store.subscribe,
    getSnapshot: store.getSnapshot,
    refresh: async (taskId) => {
      mergeOne(await source.files({ id: taskId }));
    },
    files: async (taskId, compare) => {
      if (compare !== undefined) {
        return source.files({ id: taskId, compare });
      }
      const snapshot = await source.files({ id: taskId });
      mergeOne(snapshot);
      return snapshot;
    },
    diff: async (taskId, path, compare, workspaceRevision) => {
      // `changes.diff` is fenced by the revision the snapshot was read under: a workspace attached
      // between the read and the click refuses instead of diffing a file the user did not see.
      const revision = workspaceRevision ?? (await resolveRevision(taskId));
      return source.diff({
        taskId,
        path,
        workspaceRevision: revision,
        ...(compare === undefined ? {} : { compare }),
      });
    },
    refs: async (taskId, workspaceRevision) => {
      if (source.refs === undefined) {
        throw new Error("changes.refs is not available");
      }
      const revision = workspaceRevision ?? (await resolveRevision(taskId));
      return source.refs({ taskId, workspaceRevision: revision });
    },
    close: () => {
      unsubscribe();
      watching = undefined;
    },
  };
}
