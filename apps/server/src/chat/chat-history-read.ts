import type { ChatItem, ChatModelRef } from "@corral/protocol/chat";
import { projectComposerContextForProvider } from "@corral/protocol/composer-context";
import { redactHandoffText, stripHandoffWrapper } from "./chat-handoff.ts";
import type { ChatHistoryReadResult } from "./chat-timeline-store.ts";

/** Text budget of one read when the caller passes no `maxChars`. */
export const READ_HISTORY_DEFAULT_MAX_CHARS = 4000;
/** Largest text budget a caller may ask for, so one read cannot flood the agent's context. */
export const READ_HISTORY_MAX_CHARS = 16 * 1024;

/** One active row as the tool returns it, after redaction and windowing. */
export interface ChatHistoryPayloadItem {
  readonly seq: number;
  readonly itemId: string;
  readonly kind: ChatItem["kind"];
  readonly text: string;
  readonly textOffset: number;
  /** Where the next chunk of this same item starts, or `null` when this chunk reached its end. */
  readonly nextTextOffset: number | null;
}

/** Arguments for the call that continues this response. */
export interface ChatHistoryCursor {
  readonly itemId?: string;
  readonly fromSeq?: number;
  readonly textOffset?: number;
}

export interface ChatHistoryPayload {
  readonly items: readonly ChatHistoryPayloadItem[];
  readonly hasMore: boolean;
  readonly next: ChatHistoryCursor | null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function formatModel(model: ChatModelRef | null): string {
  if (model === null) return "";
  return model.provider ? ` (${model.provider}/${model.id})` : ` (${model.id})`;
}

function describeItem(item: ChatItem): string {
  switch (item.kind) {
    case "user-message": {
      const projected =
        item.reviewComments === undefined || item.reviewComments.length === 0
          ? item.text
          : projectComposerContextForProvider(item.text, undefined, item.reviewComments);
      const names = (item.attachments ?? [])
        .map((attachment) => attachment.filename)
        .filter((name): name is string => name !== undefined && name.length > 0);
      if (names.length === 0) return projected;
      const attachments = `[Attachments: ${names.join(", ")}]`;
      return projected.length === 0 ? attachments : `${projected}\n\n${attachments}`;
    }
    case "assistant-message":
    case "reasoning":
    case "notice":
    case "error":
      return item.text;
    case "tool-call": {
      const parts = [`Tool ${item.name} (${item.status})`, `Arguments:\n${item.arguments}`];
      if (item.output !== null && item.output.length > 0) parts.push(`Output:\n${item.output}`);
      if (item.diff !== null) {
        const where = item.diff.path === null ? "" : `: ${item.diff.path}`;
        parts.push(`Diff${where}\n${item.diff.text}`);
      }
      return parts.join("\n\n");
    }
    case "user-request": {
      const parts = [`Request (${item.request}, ${item.status}): ${item.title}`];
      if (item.body !== null && item.body.length > 0) parts.push(item.body);
      if (item.answer !== undefined) parts.push(`Answer: ${String(item.answer)}`);
      return parts.join("\n\n");
    }
    case "subagent-result":
      return `Subagent ${item.title ?? item.subagentId} (${item.status}): ${item.resultPreview ?? ""}`;
    case "provider-switch": {
      const from = `${item.fromKind}${formatModel(item.fromModel)}`;
      const to = `${item.toKind}${formatModel(item.toModel)}`;
      const failed = item.status === "failed" ? ` (failed: ${item.error ?? "unknown"})` : "";
      return `[Switched provider: ${from} → ${to}]${failed}`;
    }
  }
}

/**
 * Turns one store read into the tool's answer: every item is redacted like the handoff builder
 * and stripped of prior handoff wrappers, then chunked so the total text stays within `maxChars`.
 * `textOffset` applies to the first item only, which is the item a cursor from a prior response
 * names; the response's `next` says how to continue either that item or the following `seq`.
 */
export function renderChatHistoryRead(
  result: ChatHistoryReadResult,
  options: { textOffset?: number | undefined; maxChars?: number | undefined } = {},
): ChatHistoryPayload {
  const maxChars = clamp(
    options.maxChars ?? READ_HISTORY_DEFAULT_MAX_CHARS,
    1,
    READ_HISTORY_MAX_CHARS,
  );
  let remaining = maxChars;
  const items: ChatHistoryPayloadItem[] = [];
  let next: ChatHistoryCursor | null = null;

  for (const [index, entry] of result.items.entries()) {
    const text = redactHandoffText(stripHandoffWrapper(describeItem(entry.item)));
    const offset = index === 0 ? clamp(options.textOffset ?? 0, 0, text.length) : 0;
    if (remaining <= 0) {
      // Only later items reach here, always with offset 0. Continue the forward page at this row
      // rather than switching to a single-item cursor, which would strand the rows after it.
      next = { fromSeq: entry.seq };
      break;
    }
    const chunk = text.slice(offset, offset + remaining);
    remaining -= chunk.length;
    const nextTextOffset = offset + chunk.length < text.length ? offset + chunk.length : null;
    items.push({
      seq: entry.seq,
      itemId: entry.item.id,
      kind: entry.item.kind,
      text: chunk,
      textOffset: offset,
      nextTextOffset,
    });
    if (nextTextOffset !== null) {
      next = { itemId: entry.item.id, textOffset: nextTextOffset };
      break;
    }
  }

  if (next === null && result.hasMore) {
    const last = items[items.length - 1];
    if (last !== undefined) next = { fromSeq: last.seq + 1 };
  }

  return { items, hasMore: result.hasMore || next !== null, next };
}
