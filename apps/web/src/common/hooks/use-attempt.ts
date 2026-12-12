import { describeError } from "@corral/client/rpc-errors";
import { useCallback, useLayoutEffect, useRef, useState } from "react";

type Attempt = { status: "idle" | "pending" } | { status: "error"; error: unknown };

export function useAttempt() {
  const [state, setState] = useState<Attempt>({ status: "idle" });
  const mounted = useRef(false);
  const running = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = useCallback(async (work: () => Promise<void>) => {
    if (!mounted.current || running.current) return;
    running.current = true;
    setState({ status: "pending" });
    try {
      await work();
      if (mounted.current) setState({ status: "idle" });
    } catch (error) {
      if (mounted.current) setState({ status: "error", error });
    } finally {
      running.current = false;
    }
  }, []);
  const reset = useCallback(() => {
    if (mounted.current && !running.current) setState({ status: "idle" });
  }, []);
  const failed = state.status === "error";
  return {
    status: state.status,
    pending: state.status === "pending",
    failed,
    error: failed ? state.error : undefined,
    message: failed ? describeError(state.error) : undefined,
    run,
    reset,
  };
}
