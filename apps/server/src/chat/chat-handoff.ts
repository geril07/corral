import type { ChatItem, ChatModelRef, ChatToolCall } from "@corral/protocol/chat";
import type { AgentKind } from "@corral/protocol/config";
import { isAbsolute, relative, resolve } from "node:path";

/** Default character budget (~16k tokens / 64 KiB) when the target model's context window is unknown. */
export const DEFAULT_HANDOFF_BUDGET_CHARS = 64 * 1024;
/** Floor and ceiling when sizing the handoff budget from a target model's context window. */
const MIN_CONTEXT_HANDOFF_CHARS = 8 * 1024;
const MAX_CONTEXT_HANDOFF_CHARS = 256 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 400;

export const HANDOFF_OPEN_TAG = "<chat-history-summary>";
export const HANDOFF_CLOSE_TAG = "</chat-history-summary>";

const LEADING_HANDOFF_PATTERN = /^\s*<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/;

/** Best-effort secret and token patterns redacted before handoff text leaves SQLite for another provider. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /(\b[A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|SECRET|PASSWORD|PASSWD|TOKEN)\b\s*[:=]\s*["']?)([^\s"'`,;]{8,})(["']?)/gi,
];

export interface HandoffSummaryStats {
  readonly includedItems: number;
  readonly omittedItems: number;
  readonly truncated: boolean;
  readonly charCount: number;
  readonly budgetChars: number;
}

export interface BuildHandoffInput {
  readonly items: readonly ChatItem[];
  readonly fromKind: AgentKind;
  readonly toKind: AgentKind;
  readonly taskPrompt?: string | null | undefined;
  readonly workspacePath?: string | null | undefined;
  /** Target model's context window in tokens, when known from catalog. */
  readonly contextWindowTokens?: number | null | undefined;
  /** Explicit character cap override (primarily for tests). */
  readonly budgetChars?: number | undefined;
}

export interface BuildHandoffResult {
  /** Wrapped `<chat-history-summary>…</chat-history-summary>` text, or `null` when history is empty. */
  readonly text: string | null;
  readonly stats: HandoffSummaryStats;
}

/** Strips any leading `<chat-history-summary>…</chat-history-summary>` wrapper from a user message. */
export function stripHandoffWrapper(text: string): string {
  let current = text;
  while (LEADING_HANDOFF_PATTERN.test(current)) {
    current = current.replace(LEADING_HANDOFF_PATTERN, "");
  }
  return current.trim();
}

/** Combines an optional `<chat-history-summary>` block with the user's new prompt without nesting. */
export function composeHandoffPrompt(handoffText: string | null, userPrompt: string): string {
  const cleanUserPrompt = stripHandoffWrapper(userPrompt);
  if (handoffText === null) return cleanUserPrompt;
  return `${handoffText}\n\n${cleanUserPrompt}`;
}

/** Redacts token-shaped substrings and common secret assignments from text. */
export function redactHandoffText(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.source.startsWith("(\\b[A-Z0-9_]*")) {
      result = result.replace(pattern, "$1[REDACTED]$3");
    } else if (pattern.source.startsWith("\\bBearer")) {
      result = result.replace(pattern, "Bearer [REDACTED]");
    } else {
      result = result.replace(pattern, "[REDACTED]");
    }
  }
  return result;
}

/** Computes the character budget from an optional target context window (25% of window, bounded). */
export function handoffBudgetForWindow(contextWindowTokens?: number | null): number {
  if (
    contextWindowTokens === null ||
    contextWindowTokens === undefined ||
    !Number.isFinite(contextWindowTokens) ||
    contextWindowTokens <= 0
  ) {
    return DEFAULT_HANDOFF_BUDGET_CHARS;
  }
  const estimatedChars = Math.floor(contextWindowTokens * 4 * 0.25);
  return Math.max(MIN_CONTEXT_HANDOFF_CHARS, Math.min(MAX_CONTEXT_HANDOFF_CHARS, estimatedChars));
}

function toWorkspaceRelativePath(candidate: string, workspacePath?: string | null): string | null {
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || trimmed.length > 512) return null;
  if (!isAbsolute(trimmed)) {
    const normalized = trimmed.replaceAll("\\", "/").replace(/^\.\//, "");
    if (normalized.startsWith("..")) return null;
    return normalized;
  }
  if (!workspacePath) return null;
  const root = resolve(workspacePath);
  const full = resolve(trimmed);
  const rel = relative(root, full).replaceAll("\\", "/");
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

function extractToolPaths(call: ChatToolCall, workspacePath?: string | null): string[] {
  const paths = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const rel = toWorkspaceRelativePath(raw, workspacePath);
    if (rel !== null) paths.add(rel);
  };
  if (call.diff?.path) add(call.diff.path);
  try {
    const parsed: unknown = JSON.parse(call.arguments);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["path", "file", "file_path", "filePath", "target", "target_file"]) {
        add(record[key]);
      }
      if (Array.isArray(record["paths"])) {
        for (const item of record["paths"]) add(item);
      }
      if (Array.isArray(record["files"])) {
        for (const item of record["files"]) add(item);
      }
    }
  } catch {
    // Non-JSON tool arguments are ignored for path extraction.
  }
  return [...paths];
}

/**
 * Only short, plain text output is safe to include as a snippet; binary/control-heavy or
 * unclassifiable blobs fall back to tool name, status, and workspace-relative paths.
 */
function safeToolSnippet(output: string | null): string | null {
  if (output === null) return null;
  const trimmed = output.trim();
  if (trimmed.length === 0) return null;
  // Reject control chars (except \t, \n, \r) that indicate binary or terminal escape dumps.
  for (let i = 0; i < Math.min(trimmed.length, 1024); i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return null;
  }
  const redacted = redactHandoffText(trimmed);
  const singleSpaced = redacted.replace(/\r\n/g, "\n");
  if (singleSpaced.length <= MAX_TOOL_OUTPUT_CHARS) return singleSpaced;
  return `${singleSpaced.slice(0, MAX_TOOL_OUTPUT_CHARS)}…`;
}

function formatModel(model: ChatModelRef | null): string {
  if (model === null) return "";
  return model.provider ? ` (${model.provider}/${model.id})` : ` (${model.id})`;
}

function formatHandoffEntry(item: ChatItem, workspacePath?: string | null): string | null {
  switch (item.kind) {
    case "user-message": {
      const stripped = stripHandoffWrapper(item.text);
      if (stripped.length === 0) return null;
      return `User: ${redactHandoffText(stripped)}`;
    }
    case "assistant-message": {
      const trimmed = item.text.trim();
      if (trimmed.length === 0) return null;
      return `Assistant: ${redactHandoffText(trimmed)}`;
    }
    case "tool-call": {
      const paths = extractToolPaths(item, workspacePath);
      const pathPart = paths.length > 0 ? ` [${paths.join(", ")}]` : "";
      const snippet = safeToolSnippet(item.output);
      if (snippet !== null) {
        return `Tool ${item.name} (${item.status})${pathPart}: ${snippet}`;
      }
      return `Tool ${item.name} (${item.status})${pathPart}`;
    }
    case "provider-switch":
      return `[Switched provider: ${item.fromKind}${formatModel(item.fromModel)} → ${item.toKind}${formatModel(item.toModel)}]`;
    case "reasoning":
    case "user-request":
    case "notice":
    case "error":
      return null;
  }
}

function wrapHandoff(body: string, fromKind: AgentKind, toKind: AgentKind): string {
  return `${HANDOFF_OPEN_TAG}\nConversation history before switching from ${fromKind} to ${toKind}.\n\n${body}\n${HANDOFF_CLOSE_TAG}`;
}

function omittedMarker(count: number): string {
  return `[Earlier chat history omitted: ${count} ${count === 1 ? "item" : "items"}]`;
}

function truncateSingleEntry(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 16) return text.slice(0, Math.max(0, maxChars));
  const suffix = "… [truncated]";
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`;
}

/**
 * Builds a budgeted, redacted `<chat-history-summary>` from all prior active root-scope items.
 * Preserves the original task prompt (first entry) and newest tail turns, trimming oldest middle
 * turns first when the budget is exceeded.
 */
export function buildChatHandoff(input: BuildHandoffInput): BuildHandoffResult {
  const budgetChars =
    input.budgetChars ?? handoffBudgetForWindow(input.contextWindowTokens ?? null);
  const entries: string[] = [];

  for (const item of input.items) {
    const formatted = formatHandoffEntry(item, input.workspacePath);
    if (formatted !== null) entries.push(formatted);
  }

  const trimmedTaskPrompt = input.taskPrompt?.trim();
  if (trimmedTaskPrompt) {
    const taskEntry = `User: ${redactHandoffText(trimmedTaskPrompt)}`;
    const firstUser = entries.find((entry) => entry.startsWith("User: "));
    if (firstUser !== taskEntry) {
      entries.unshift(taskEntry);
    }
  }

  if (entries.length === 0) {
    return {
      text: null,
      stats: {
        includedItems: 0,
        omittedItems: 0,
        truncated: false,
        charCount: 0,
        budgetChars,
      },
    };
  }

  const wrapperOverhead = wrapHandoff("", input.fromKind, input.toKind).length;
  const bodyBudget = Math.max(0, budgetChars - wrapperOverhead);
  const fullBody = entries.join("\n\n");

  if (fullBody.length <= bodyBudget) {
    const text = wrapHandoff(fullBody, input.fromKind, input.toKind);
    return {
      text,
      stats: {
        includedItems: entries.length,
        omittedItems: 0,
        truncated: false,
        charCount: text.length,
        budgetChars,
      },
    };
  }

  // Keep the original task prompt (entries[0]) and as many newest tail entries as fit,
  // trimming oldest middle turns first.
  const firstEntry = entries[0]!;
  if (entries.length === 1) {
    const body = truncateSingleEntry(firstEntry, bodyBudget);
    const text = wrapHandoff(body, input.fromKind, input.toKind);
    return {
      text,
      stats: {
        includedItems: 1,
        omittedItems: 0,
        truncated: true,
        charCount: text.length,
        budgetChars,
      },
    };
  }

  // Reserve room for the first entry (capped at half the body budget if huge) + omission marker.
  const maxFirstChars = Math.max(64, Math.floor(bodyBudget * 0.4));
  const keptFirst =
    firstEntry.length <= maxFirstChars
      ? firstEntry
      : truncateSingleEntry(firstEntry, maxFirstChars);
  const tail: string[] = [];

  for (let i = entries.length - 1; i >= 1; i -= 1) {
    const candidate = entries[i]!;
    const omittedCount = i - 1;
    const parts = [keptFirst];
    if (omittedCount > 0) parts.push(omittedMarker(omittedCount));
    parts.push(...tail.toReversed(), candidate);
    const joined = parts.join("\n\n");
    if (joined.length <= bodyBudget) {
      tail.push(candidate);
    } else {
      break;
    }
  }

  const omittedItems = Math.max(0, entries.length - 1 - tail.length);
  const parts = [keptFirst];
  if (omittedItems > 0) parts.push(omittedMarker(omittedItems));
  if (tail.length > 0) {
    parts.push(...tail.toReversed());
  } else if (entries.length > 1) {
    // Even the newest item alone exceeded remaining space: include a truncated slice of it.
    const prefix = `${parts.join("\n\n")}\n\n`;
    const remaining = bodyBudget - prefix.length;
    if (remaining > 32) {
      parts.push(truncateSingleEntry(entries[entries.length - 1]!, remaining));
    }
  }

  const body = parts.join("\n\n");
  const includedItems = 1 + (parts.length - 1 - (omittedItems > 0 ? 1 : 0));
  const actualOmitted = Math.max(0, entries.length - includedItems);
  const text = wrapHandoff(body, input.fromKind, input.toKind);

  return {
    text,
    stats: {
      includedItems,
      omittedItems: actualOmitted,
      truncated: true,
      charCount: text.length,
      budgetChars,
    },
  };
}
