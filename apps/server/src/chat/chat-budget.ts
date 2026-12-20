import type {
  ChatItem,
  ChatToolCall,
  ChatUserMessage,
  ChatUserRequest,
} from "@corral/protocol/chat";
import { MAX_REVIEW_COMMENTS_PER_MESSAGE } from "@corral/protocol/composer-context";

/** Maximum UTF-8 bytes across `arguments`, `output`, and `diff.text` on a `tool-call` item. */
export const TOOL_CALL_BUDGET_BYTES = 64 * 1024;
/** Maximum UTF-8 bytes for all other chat item kinds. */
export const DEFAULT_ITEM_BUDGET_BYTES = 256 * 1024;

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes, appending `…[truncated N KB]` when trimmed.
 *
 * The returned string always fits within `maxBytes`, so calling this function twice on the same
 * text is strictly idempotent. Cuts never split a UTF-16 surrogate pair.
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes <= maxBytes) return text;
  if (maxBytes <= 0) return "";

  // Compute the marker using the approximate omitted size, then refine once so the final string
  // stays within `maxBytes` even if the digit count of `N` changes.
  let omitted = Math.max(1, totalBytes - maxBytes);
  let marker = truncationMarker(omitted);
  let markerBytes = Buffer.byteLength(marker, "utf8");

  if (markerBytes >= maxBytes) {
    return sliceUtf8(marker, maxBytes);
  }

  let prefixBudget = maxBytes - markerBytes;
  let prefix = sliceUtf8(text, prefixBudget);
  const actualOmitted = Math.max(1, totalBytes - Buffer.byteLength(prefix, "utf8"));
  const refinedMarker = truncationMarker(actualOmitted);
  const refinedMarkerBytes = Buffer.byteLength(refinedMarker, "utf8");
  if (refinedMarkerBytes !== markerBytes) {
    marker = refinedMarker;
    markerBytes = refinedMarkerBytes;
    if (markerBytes >= maxBytes) return sliceUtf8(marker, maxBytes);
    prefixBudget = maxBytes - markerBytes;
    prefix = sliceUtf8(text, prefixBudget);
  }

  return prefix + marker;
}

function truncationMarker(omittedBytes: number): string {
  const kb = Math.max(1, Math.round(omittedBytes / 1024));
  return `…[truncated ${kb} KB]`;
}

/** Slices `text` to the longest valid UTF-16 prefix whose UTF-8 encoding is at most `maxBytes`. */
function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

  // Binary search on UTF-16 code-unit length; fast even for megabyte strings.
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    const candidate = adjustSurrogateBoundary(text, mid);
    if (Buffer.byteLength(text.slice(0, candidate), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, adjustSurrogateBoundary(text, low));
}

function adjustSurrogateBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  // Avoid leaving a dangling high surrogate at the end of the prefix.
  if (code >= 0xd800 && code <= 0xdbff) return index - 1;
  return index;
}

/**
 * Water-filling allocation of `budget` bytes across `sizes`: fields already within their fair share
 * keep their exact byte size, and only oversized fields are capped. Because every resulting size is
 * `<= allocation`, the sum is `<= budget`, making repeated enforcement idempotent.
 */
function allocateBudgets(sizes: readonly number[], budget: number): number[] {
  const result = Array.from({ length: sizes.length }, () => 0);
  const order = sizes.map((size, index) => ({ size, index })).sort((a, b) => a.size - b.size);
  let remainingBudget = budget;
  let remainingCount = order.length;
  for (const entry of order) {
    const share = Math.floor(remainingBudget / remainingCount);
    const allocated = Math.min(entry.size, share);
    result[entry.index] = allocated;
    remainingBudget -= allocated;
    remainingCount -= 1;
  }
  return result;
}

function enforceToolCallBudget(item: ChatToolCall): ChatToolCall {
  const fields: Array<{ key: "arguments" | "output" | "diff"; text: string; bytes: number }> = [
    { key: "arguments", text: item.arguments, bytes: Buffer.byteLength(item.arguments, "utf8") },
  ];
  if (item.output !== null) {
    fields.push({
      key: "output",
      text: item.output,
      bytes: Buffer.byteLength(item.output, "utf8"),
    });
  }
  if (item.diff !== null) {
    fields.push({
      key: "diff",
      text: item.diff.text,
      bytes: Buffer.byteLength(item.diff.text, "utf8"),
    });
  }

  const totalBytes = fields.reduce((sum, field) => sum + field.bytes, 0);
  if (totalBytes <= TOOL_CALL_BUDGET_BYTES) return item;

  const budgets = allocateBudgets(
    fields.map((field) => field.bytes),
    TOOL_CALL_BUDGET_BYTES,
  );
  let nextArguments = item.arguments;
  let nextOutput = item.output;
  let nextDiff = item.diff;
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!;
    const truncated = truncateUtf8(field.text, budgets[i]!);
    if (field.key === "arguments") nextArguments = truncated;
    else if (field.key === "output") nextOutput = truncated;
    else if (field.key === "diff" && nextDiff !== null) {
      nextDiff = { ...nextDiff, text: truncated };
    }
  }
  return {
    ...item,
    arguments: nextArguments,
    output: nextOutput,
    diff: nextDiff,
  };
}

function enforceUserRequestBudget(item: ChatUserRequest): ChatUserRequest {
  const fields: Array<{
    key: "title" | "body" | "placeholder" | "prefill" | "answer";
    text: string;
    bytes: number;
  }> = [{ key: "title", text: item.title, bytes: Buffer.byteLength(item.title, "utf8") }];
  if (item.body !== null) {
    fields.push({ key: "body", text: item.body, bytes: Buffer.byteLength(item.body, "utf8") });
  }
  if (item.placeholder !== null) {
    fields.push({
      key: "placeholder",
      text: item.placeholder,
      bytes: Buffer.byteLength(item.placeholder, "utf8"),
    });
  }
  if (item.prefill !== null) {
    fields.push({
      key: "prefill",
      text: item.prefill,
      bytes: Buffer.byteLength(item.prefill, "utf8"),
    });
  }
  if (typeof item.answer === "string") {
    fields.push({
      key: "answer",
      text: item.answer,
      bytes: Buffer.byteLength(item.answer, "utf8"),
    });
  }

  const totalBytes = fields.reduce((sum, field) => sum + field.bytes, 0);
  if (totalBytes <= DEFAULT_ITEM_BUDGET_BYTES) return item;

  const budgets = allocateBudgets(
    fields.map((field) => field.bytes),
    DEFAULT_ITEM_BUDGET_BYTES,
  );
  const next: ChatUserRequest = { ...item };
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!;
    const truncated = truncateUtf8(field.text, budgets[i]!);
    if (field.key === "title") next.title = truncated;
    else if (field.key === "body") next.body = truncated;
    else if (field.key === "placeholder") next.placeholder = truncated;
    else if (field.key === "prefill") next.prefill = truncated;
    else if (field.key === "answer") next.answer = truncated;
  }
  return next;
}

function enforceUserMessageBudget(item: ChatUserMessage): ChatUserMessage {
  const comments = item.reviewComments;
  if (comments === undefined || comments.length === 0) {
    const truncated = truncateUtf8(item.text, DEFAULT_ITEM_BUDGET_BYTES);
    return truncated === item.text ? item : { ...item, text: truncated };
  }

  const capped = comments.slice(0, MAX_REVIEW_COMMENTS_PER_MESSAGE);
  const fields: Array<{
    target:
      | "text"
      | { index: number; key: "comment" | "excerpt" | "contextBefore" | "contextAfter" };
    text: string;
    bytes: number;
  }> = [{ target: "text", text: item.text, bytes: Buffer.byteLength(item.text, "utf8") }];

  for (let i = 0; i < capped.length; i += 1) {
    const record = capped[i]!;
    fields.push({
      target: { index: i, key: "comment" },
      text: record.comment,
      bytes: Buffer.byteLength(record.comment, "utf8"),
    });
    fields.push({
      target: { index: i, key: "excerpt" },
      text: record.excerpt,
      bytes: Buffer.byteLength(record.excerpt, "utf8"),
    });
    if (record.contextBefore !== undefined) {
      fields.push({
        target: { index: i, key: "contextBefore" },
        text: record.contextBefore,
        bytes: Buffer.byteLength(record.contextBefore, "utf8"),
      });
    }
    if (record.contextAfter !== undefined) {
      fields.push({
        target: { index: i, key: "contextAfter" },
        text: record.contextAfter,
        bytes: Buffer.byteLength(record.contextAfter, "utf8"),
      });
    }
  }

  const totalBytes = fields.reduce((sum, field) => sum + field.bytes, 0);
  if (totalBytes <= DEFAULT_ITEM_BUDGET_BYTES && capped.length === comments.length) {
    return item;
  }

  const budgets = allocateBudgets(
    fields.map((field) => field.bytes),
    DEFAULT_ITEM_BUDGET_BYTES,
  );
  let nextText = item.text;
  const nextComments = capped.map((record) => ({ ...record }));
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]!;
    const truncated = truncateUtf8(field.text, budgets[i]!);
    if (field.target === "text") {
      nextText = truncated;
    } else {
      nextComments[field.target.index]![field.target.key] = truncated;
    }
  }
  return { ...item, text: nextText, reviewComments: nextComments };
}

/**
 * Enforces the server's item size budget before SQLite persistence and wire delivery.
 *
 * - `tool-call`: max 64 KiB across `arguments`, `output`, and `diff.text`.
 * - All other kinds: max 256 KiB.
 * - Idempotent: `enforceItemBudget(enforceItemBudget(item))` equals `enforceItemBudget(item)`.
 */
export function enforceItemBudget(item: ChatItem): ChatItem {
  switch (item.kind) {
    case "tool-call":
      return enforceToolCallBudget(item);
    case "user-request":
      return enforceUserRequestBudget(item);
    case "user-message":
      return enforceUserMessageBudget(item);
    case "subagent-result":
      return item;
    case "provider-switch":
      return item.error === undefined
        ? item
        : { ...item, error: truncateUtf8(item.error, DEFAULT_ITEM_BUDGET_BYTES) };
    case "assistant-message":
    case "reasoning":
    case "notice":
    case "error": {
      const truncated = truncateUtf8(item.text, DEFAULT_ITEM_BUDGET_BYTES);
      return truncated === item.text ? item : { ...item, text: truncated };
    }
  }
}
