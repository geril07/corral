import type { Session, Task, TerminalInfo } from "@corral/protocol/rpc";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { taskTabsKey } from "../../common/storage-keys.ts";
import {
  COMPANION_DEFAULT_WIDTH,
  COMPANION_MAX_WIDTH,
  COMPANION_MIN_WIDTH,
  defaultLayout,
  parseLayout,
  reconcileLayout,
  serializeLayout,
  type TaskTabLayout,
} from "./task-tabs.ts";

/** The main pane keeps this much room before the companion group grows into it. */
export const MAIN_MIN_WIDTH = 360;

function readLayout(taskId: string): TaskTabLayout | undefined {
  try {
    return parseLayout(window.localStorage.getItem(taskTabsKey(taskId)));
  } catch {
    return undefined;
  }
}

function storeLayout(taskId: string, layout: TaskTabLayout): void {
  try {
    window.localStorage.setItem(taskTabsKey(taskId), serializeLayout(layout));
  } catch {
    // A device preference that cannot be kept must not break the workspace.
  }
}

/**
 * One task's device-local working-area layout. A task never opened here starts from the default
 * (primary first); every later change is written for that task only. The server owns no layout.
 */
export function useTaskTabLayout(
  task: Task | undefined,
  sessions: readonly Session[],
  terminals: readonly TerminalInfo[],
  terminalsLoaded: boolean,
  pendingTerminalsRef: RefObject<ReadonlySet<string>>,
) {
  const [layouts, setLayouts] = useState<ReadonlyMap<string, TaskTabLayout>>(() => new Map());
  const layoutsRef = useRef(layouts);
  const taskKey = useMemo(
    () =>
      task === undefined ? undefined : { id: task.id, primarySessionId: task.primarySessionId },
    [task?.id, task?.primarySessionId],
  );
  const sessionsRef = useRef(sessions);
  const terminalsRef = useRef(terminals);
  const terminalsLoadedRef = useRef(terminalsLoaded);
  const taskRef = useRef(taskKey);
  useLayoutEffect(() => {
    sessionsRef.current = sessions;
    terminalsRef.current = terminals;
    terminalsLoadedRef.current = terminalsLoaded;
    taskRef.current = taskKey;
  }, [sessions, terminals, terminalsLoaded, taskKey]);

  // A session's status or terminal's size/label updates frequently; only a change in the set of
  // live ids can change the layout, so keep the reconciled object identity stable.
  const sessionKey = useMemo(() => {
    if (taskKey === undefined) return "";
    return sessions
      .filter((session) => session.taskId === taskKey.id)
      .map((session) => `${session.id}:${session.state === "stopped" ? "s" : "a"}`)
      .join("|");
  }, [sessions, taskKey?.id]);
  const terminalKey = useMemo(() => {
    if (taskKey === undefined) return "";
    return terminals
      .filter((terminal) => terminal.taskId === taskKey.id && terminal.exit === null)
      .map((terminal) => terminal.id)
      .join("|");
  }, [terminals, taskKey?.id]);
  const layoutSessions = useMemo(
    () =>
      taskKey === undefined ? [] : sessions.filter((session) => session.taskId === taskKey.id),
    [sessionKey],
  );
  const layoutTerminals = useMemo(
    () =>
      taskKey === undefined
        ? []
        : terminals.filter((terminal) => terminal.taskId === taskKey.id && terminal.exit === null),
    [terminalKey],
  );
  const base = useMemo(
    () => (taskKey === undefined ? undefined : (layouts.get(taskKey.id) ?? readLayout(taskKey.id))),
    [layouts, taskKey?.id],
  );
  const layout = useMemo(
    () =>
      taskKey === undefined
        ? undefined
        : reconcileLayout(base, taskKey, layoutSessions, layoutTerminals, {
            terminalsLoaded,
            pendingTerminals: pendingTerminalsRef.current,
          }),
    [base, taskKey, layoutSessions, layoutTerminals, terminalsLoaded, pendingTerminalsRef],
  );

  useEffect(() => {
    const id = taskKey?.id;
    if (id === undefined) return undefined;
    const key = taskTabsKey(id);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key) return;
      const parsed = parseLayout(event.newValue);
      if (parsed === undefined) return;
      const map = new Map(layoutsRef.current);
      map.set(id, parsed);
      layoutsRef.current = map;
      setLayouts(map);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [taskKey?.id]);

  /**
   * Applies a change to one named task's layout. Async work (a close waits for its session to
   * stop) keeps the task that owned the action, so switching tasks meanwhile cannot write the
   * change onto the task now on screen.
   */
  const changeFor = useCallback(
    (
      target: Pick<Task, "id" | "primarySessionId">,
      update: (current: TaskTabLayout) => TaskTabLayout,
    ) => {
      // Compute once, outside a state updater: React may re-run an updater, and storing inside it
      // made a second run read the value the first run had just written.
      const previous = layoutsRef.current;
      const targetSessions = sessionsRef.current.filter((session) => session.taskId === target.id);
      const targetTerminals = terminalsRef.current.filter(
        (terminal) => terminal.taskId === target.id && terminal.exit === null,
      );
      const storedBase =
        readLayout(target.id) ??
        previous.get(target.id) ??
        defaultLayout(target, targetSessions, targetTerminals);
      const current = reconcileLayout(storedBase, target, targetSessions, targetTerminals, {
        terminalsLoaded: terminalsLoadedRef.current,
        pendingTerminals: pendingTerminalsRef.current,
      });
      const next = update(current);
      if (next === current) return;
      storeLayout(target.id, next);
      const map = new Map(previous);
      map.set(target.id, next);
      layoutsRef.current = map;
      setLayouts(map);
    },
    [],
  );

  const change = useCallback(
    (update: (current: TaskTabLayout) => TaskTabLayout) => {
      const currentTask = taskRef.current;
      if (currentTask === undefined) return;
      changeFor(currentTask, update);
    },
    [changeFor],
  );

  return { layout, change, changeFor };
}

/**
 * The width range the companion actually has. The main pane keeps 360 px and the companion 160 px;
 * in a working area too narrow for both floors the companion keeps its own and the main pane goes
 * under its floor, so a split on a small window is cramped rather than frozen.
 */
export function companionRange(available: number): { min: number; max: number } {
  if (available <= 0) return { min: COMPANION_MIN_WIDTH, max: COMPANION_DEFAULT_WIDTH };
  const max = Math.min(
    COMPANION_MAX_WIDTH,
    available,
    Math.max(COMPANION_MIN_WIDTH, available - MAIN_MIN_WIDTH),
  );
  return { min: Math.min(COMPANION_MIN_WIDTH, max), max };
}

/** The width the companion actually gets, inside {@link companionRange}. */
export function companionWidthFor(preferred: number, available: number): number {
  const { min, max } = companionRange(available);
  return Math.round(Math.max(min, Math.min(preferred, max)));
}

/**
 * The working area's measured width and the companion width the frame can show. A resize is
 * clamped to the rendered range before it is stored, so a later frame does not jump.
 */
export function useCompanionSplit(
  layout: TaskTabLayout | undefined,
  change: (update: (current: TaskTabLayout) => TaskTabLayout) => void,
) {
  const [available, setAvailable] = useState(() => Math.max(0, window.innerWidth - 336));
  useLayoutEffect(() => {
    const node = document.querySelector<HTMLElement>(".visual-workspace-body");
    if (node === null) return undefined;
    const measure = () => setAvailable(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const companionWidth = companionWidthFor(
    layout?.companionWidth ?? COMPANION_DEFAULT_WIDTH,
    available,
  );
  const companionLimits = companionRange(available);
  const resizeCompanion = useCallback(
    (next: number) => {
      const width = Math.max(companionLimits.min, Math.min(companionLimits.max, Math.round(next)));
      change((current) =>
        current.companionWidth === width ? current : { ...current, companionWidth: width },
      );
    },
    [change, companionLimits.max, companionLimits.min],
  );
  return { available, companionWidth, companionLimits, resizeCompanion };
}
