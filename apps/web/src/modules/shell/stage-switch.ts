import type { ChatSwitchTarget } from "@corral/protocol/chat";
import type { StagedProviderSwitch } from "../chat/index.ts";

/**
 * Stages a target and drops the local optimistic copy when the call settles. The server publishes
 * the durable value, so a later render reads that value even when another client changed it in
 * between. A slow earlier response cannot clear a newer stage call.
 */
export async function stageSwitchWithSettle(input: {
  sessionId: string;
  next: StagedProviderSwitch | null;
  pending: Map<string, number>;
  set: (sessionId: string, next: StagedProviderSwitch | null) => void;
  request: (target: ChatSwitchTarget | null) => Promise<unknown>;
}): Promise<void> {
  const { sessionId, next, pending, set, request } = input;
  set(sessionId, next);
  const sequence = (pending.get(sessionId) ?? 0) + 1;
  pending.set(sessionId, sequence);
  try {
    await request(next?.target ?? null);
  } finally {
    if (pending.get(sessionId) === sequence) set(sessionId, null);
  }
}
