import type { ChatItem, ChatSequencedItem, ChatUserMessage } from "@corral/protocol/chat";
import { ChatTimeline } from "./timeline.ts";

/**
 * One prompt in a provider's native transcript and the items that followed it before the next
 * prompt. A driver reads this from its own protocol; the projection that builds live items is
 * reused on a scratch timeline, so native ids and item shapes are the same on both sides.
 */
export interface ChatNativeTurn {
  prompt: ChatUserMessage;
  /** The provider's stable prompt id, or `null` when it has none and text is the only identity. */
  nativeId: string | null;
  items: ChatItem[];
}

export interface ChatNativeHistory {
  turns: ChatNativeTurn[];
}

/** One item of the active run segment, as stored, with the native id the prompt was written with. */
export interface ChatActiveItem {
  item: ChatItem;
  nativeId: string | null;
}

/** How much of one native transcript a read may project; a longer one is not reconciled. */
const NATIVE_HISTORY_ITEM_LIMIT = 100_000;

/**
 * Projects native history through a driver's existing projection into a scratch timeline. The
 * scratch timeline is bounded but never evicts under this limit, so prefix comparison sees the
 * whole transcript rather than only a hot tail.
 */
export function readNativeHistory(
  load: (timeline: ChatTimeline) => void,
  promptNativeId: (item: ChatUserMessage) => string | null = () => null,
): ChatNativeHistory {
  const timeline = new ChatTimeline({
    hotTailLimit: NATIVE_HISTORY_ITEM_LIMIT,
    snapshotTailLimit: NATIVE_HISTORY_ITEM_LIMIT,
  });
  load(timeline);
  return nativeTurnsFromItems(timeline.snapshot().items, promptNativeId);
}

/** Splits projected history at each user message; anything before the first prompt is not a turn. */
export function nativeTurnsFromItems(
  items: readonly ChatSequencedItem[],
  promptNativeId: (item: ChatUserMessage) => string | null = () => null,
): ChatNativeHistory {
  const turns: ChatNativeTurn[] = [];
  let current: ChatNativeTurn | undefined;
  for (const { item } of items) {
    if (item.kind === "user-message") {
      current = { prompt: item, nativeId: promptNativeId(item), items: [] };
      turns.push(current);
    } else if (current !== undefined) {
      current.items.push(item);
    }
  }
  return { turns };
}

export type ChatReconcileResult =
  | { status: "appended"; items: ChatActiveItem[] }
  | { status: "unchanged" }
  | { status: "diverged"; reason: string };

/**
 * Compares native prompts with the saved active segment and returns only the turns after the
 * matched prefix. It is pure: the caller writes the items, and a divergence writes nothing. A
 * prompt is matched by `nativeId` when both sides have one; otherwise by normalized text, which
 * is what a provider that omits stable prompt ids leaves.
 */
export function reconcileNativeHistory(
  stored: readonly ChatActiveItem[],
  native: ChatNativeHistory,
): ChatReconcileResult {
  const prompts = stored.filter(
    (entry): entry is ChatActiveItem & { item: ChatUserMessage } =>
      entry.item.kind === "user-message",
  );
  if (prompts.length === 0) {
    if (stored.length > 0)
      return { status: "diverged", reason: "the saved timeline has no prompt to match" };
    return appendTurns(native.turns, 0);
  }
  if (native.turns.length < prompts.length)
    return {
      status: "diverged",
      reason: `the agent's history has ${native.turns.length} of the ${prompts.length} saved prompts`,
    };
  for (const [index, prompt] of prompts.entries()) {
    const nativeTurn = native.turns[index]!;
    if (!samePrompt(prompt, nativeTurn))
      return { status: "diverged", reason: `prompt ${index + 1} differs from the agent's history` };
  }
  return appendTurns(native.turns, prompts.length);
}

function appendTurns(turns: readonly ChatNativeTurn[], from: number): ChatReconcileResult {
  if (from >= turns.length) return { status: "unchanged" };
  const items: ChatActiveItem[] = [];
  for (const turn of turns.slice(from)) {
    items.push({ item: turn.prompt, nativeId: turn.nativeId });
    for (const item of turn.items) items.push({ item, nativeId: null });
  }
  return { status: "appended", items };
}

function samePrompt(
  stored: ChatActiveItem & { item: ChatUserMessage },
  native: ChatNativeTurn,
): boolean {
  if (stored.nativeId !== null && native.nativeId !== null)
    return stored.nativeId === native.nativeId;
  return normalizePromptText(stored.item.text) === normalizePromptText(native.prompt.text);
}

function normalizePromptText(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}
