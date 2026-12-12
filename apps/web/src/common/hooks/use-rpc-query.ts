import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useConnection, useCorralClient } from "./client-context.tsx";

type Snapshot<T> =
  | { status: "idle"; data: T | undefined; error: undefined }
  | { status: "loading"; data: T | undefined; error: undefined }
  | { status: "ready"; data: T; error: undefined }
  | { status: "error"; data: T | undefined; error: unknown };

/** The key, not loader identity or window focus, controls discovery. Use a stable key. */
export function useRpcQuery<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  key: unknown,
  { enabled = true }: { enabled?: boolean } = {},
) {
  const client = useCorralClient();
  const active = useConnection().status === "connected" && enabled;
  const scope = useMemo(() => ({ client, key }), [client, key]);
  const generation = useMemo(() => ({ scope, active }), [scope, active]);
  const [result, setResult] = useState<{ generation: typeof generation; snapshot: Snapshot<T> }>();
  const load = useRef(loader);
  useLayoutEffect(() => {
    load.current = loader;
  }, [loader]);
  const current = useRef<typeof generation | null>(null);
  const request = useRef<AbortController | null>(null);
  const reload = useCallback(() => {
    const live = current.current;
    if (!live?.active || live.scope !== scope) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setResult((previous) => ({
      generation: live,
      snapshot: {
        status: "loading",
        data: previous?.generation.scope === scope ? previous.snapshot.data : undefined,
        error: undefined,
      },
    }));
    const fetchSnapshot = async () => {
      try {
        const data = await load.current(controller.signal);
        if (!controller.signal.aborted)
          setResult({ generation: live, snapshot: { status: "ready", data, error: undefined } });
      } catch (error) {
        if (!controller.signal.aborted)
          setResult((previous) => ({
            generation: live,
            snapshot: { status: "error", data: previous?.snapshot.data, error },
          }));
      }
    };
    void fetchSnapshot();
  }, [scope]);
  useLayoutEffect(() => {
    current.current = generation;
    reload();
    return () => {
      current.current = null;
      request.current?.abort();
    };
  }, [generation, reload]);
  const setSnapshot = useCallback(
    (data: T) => {
      const live = current.current;
      if (live?.scope !== scope) return;
      // A mutation acknowledgement supersedes even a read whose transport ignores abort.
      request.current?.abort();
      setResult({ generation: live, snapshot: { status: "ready", data, error: undefined } });
    },
    [scope],
  );
  const saved = result?.generation.scope === scope ? result.snapshot : undefined;
  const snapshot: Snapshot<T> = !active
    ? { status: "idle", data: saved?.data, error: undefined }
    : result?.generation === generation
      ? result.snapshot
      : { status: "loading", data: saved?.data, error: undefined };
  return {
    ...snapshot,
    reloading: snapshot.status === "loading" && snapshot.data !== undefined,
    reload,
    setSnapshot,
  };
}
