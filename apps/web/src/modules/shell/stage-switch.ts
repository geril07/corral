import type { ChatSwitchTarget } from "@corral/protocol/chat";
import type { StagedProviderSwitch } from "../chat/index.ts";

/**
 * The RPC layer has no per-call deadline, so a live but silent socket would otherwise leave the
 * optimistic copy outranking server state forever. The bound is generous enough for a slow driver
 * and short enough that a stuck stage surfaces as a failed change instead of a phantom target.
 */
const STAGE_SETTLE_TIMEOUT_MS = 10_000;

/** Latest stage call per session, shared by every composer surface that stages the same switch. */
export const stageRequests = new Map<string, number>();

/**
 * Stages a target and drops the local optimistic copy when the call settles. The server publishes
 * the durable value, so a later render reads that value even when another client changed it in
 * between. A slow earlier response cannot clear a newer stage call. A call that never answers
 * rejects at the deadline, after dropping the copy, so the picker reports the change as failed.
 */
export async function stageSwitchWithSettle(input: {
  sessionId: string;
  next: StagedProviderSwitch | null;
  pending: Map<string, number>;
  set: (sessionId: string, next: StagedProviderSwitch | null) => void;
  request: (target: ChatSwitchTarget | null) => Promise<unknown>;
  timeoutMs?: number | undefined;
}): Promise<void> {
  const { sessionId, next, pending, set, request } = input;
  set(sessionId, next);
  const sequence = (pending.get(sessionId) ?? 0) + 1;
  pending.set(sessionId, sequence);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      request(next?.target ?? null),
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(
          () => reject(new Error("Staging the provider switch timed out.")),
          input.timeoutMs ?? STAGE_SETTLE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (deadline !== undefined) clearTimeout(deadline);
    if (pending.get(sessionId) === sequence) set(sessionId, null);
  }
}
