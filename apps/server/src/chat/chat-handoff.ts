import type { ChatItem, ChatModelRef, ChatToolCall } from "@corral/protocol/chat";
import { projectComposerContextForProvider } from "@corral/protocol/composer-context";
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
/** The read-only MCP tool that resolves an omitted item by id or a `seq` page. */
export const READ_HISTORY_TOOL = "corral_read_history";
/** How many omitted item ids the marker lists before falling back to the count alone. */
const OMITTED_ID_LIST_LIMIT = 8;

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
      const projected =
        item.reviewComments === undefined || item.reviewComments.length === 0
          ? stripped
          : projectComposerContextForProvider(stripped, undefined, item.reviewComments);
      const names = (item.attachments ?? [])
        .map((attachment) => attachment.filename)
        .filter((name): name is string => name !== undefined && name.length > 0);
      const text =
        names.length === 0
          ? projected
          : `${projected}${projected.length === 0 ? "" : "\n\n"}[Attachments: ${names.join(", ")}]`;
      if (text.length === 0) return null;
      return `User: ${redactHandoffText(text)}`;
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
    case "subagent-result":
      return `Subagent ${item.title ?? item.subagentId} (${item.status}): ${item.resultPreview ?? ""}`;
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

/** One formatted history line plus the stored row it came from; the task prompt has no row. */
interface HandoffEntry {
  readonly itemId: string | null;
  readonly text: string;
}

/**
 * Names the newest omitted rows so the agent can fetch one by id, and says which tool does it;
 * the count covers whatever the id list leaves out.
 */
function omittedMarker(omitted: readonly HandoffEntry[]): string {
  const ids = omitted
    .map((entry) => entry.itemId)
    .filter((id): id is string => id !== null)
    .slice(-OMITTED_ID_LIST_LIMIT);
  const idPart = ids.length === 0 ? "" : ` (recent item ids: ${ids.join(", ")})`;
  return `[Earlier chat history omitted: ${omitted.length} ${omitted.length === 1 ? "item" : "items"}${idPart}; read them with ${READ_HISTORY_TOOL}]`;
}

/** Says a partially included item can be read in full, naming it so one call finds it. */
function truncationMarker(entry: HandoffEntry): string {
  const idPart = entry.itemId === null ? "" : ` itemId="${entry.itemId}"`;
  return `[Text truncated; read the full item with ${READ_HISTORY_TOOL}${idPart}]`;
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
 * turns first when the budget is exceeded. An omitted middle names the newest rows it dropped, so
 * the agent can read them back with the session's history tool.
 */
export function buildChatHandoff(input: BuildHandoffInput): BuildHandoffResult {
  const budgetChars =
    input.budgetChars ?? handoffBudgetForWindow(input.contextWindowTokens ?? null);
  const entries: HandoffEntry[] = [];

  for (const item of input.items) {
    const formatted = formatHandoffEntry(item, input.workspacePath);
    if (formatted !== null) entries.push({ itemId: item.id, text: formatted });
  }

  const trimmedTaskPrompt = input.taskPrompt?.trim();
  if (trimmedTaskPrompt) {
    const taskEntry = `User: ${redactHandoffText(trimmedTaskPrompt)}`;
    const firstUser = entries.find((entry) => entry.text.startsWith("User: "));
    if (firstUser?.text !== taskEntry) {
      entries.unshift({ itemId: null, text: taskEntry });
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
  const fullBody = entries.map((entry) => entry.text).join("\n\n");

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
    // A single oversized item has nothing omitted, but its full text is still retrievable.
    const marker = truncationMarker(firstEntry);
    const withMarker = bodyBudget > marker.length + 2;
    const body = truncateSingleEntry(
      firstEntry.text,
      Math.max(0, bodyBudget - (withMarker ? marker.length + 2 : 0)),
    );
    const text = wrapHandoff(
      withMarker ? `${body}\n\n${marker}` : body,
      input.fromKind,
      input.toKind,
    );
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
  const keptFirst = truncateSingleEntry(firstEntry.text, maxFirstChars);
  const tail: string[] = [];

  for (let i = entries.length - 1; i >= 1; i -= 1) {
    const candidate = entries[i]!;
    const omitted = entries.slice(1, i);
    const parts = [keptFirst];
    if (omitted.length > 0) parts.push(omittedMarker(omitted));
    parts.push(...tail.toReversed(), candidate.text);
    if (parts.join("\n\n").length <= bodyBudget) {
      tail.push(candidate.text);
    } else {
      break;
    }
  }

  /** Assembles the kept first entry, the omission marker and the accepted tail. */
  const assemble = (keptTail: readonly string[]) => {
    const omitted = entries.slice(1, entries.length - keptTail.length);
    const parts = [keptFirst];
    if (omitted.length > 0) parts.push(omittedMarker(omitted));
    parts.push(...keptTail.toReversed());
    return { body: parts.join("\n\n"), omittedItems: omitted.length };
  };

  let assembled = assemble(tail);
  // The marker grows when the last rejected candidate joins the omission list, so shed the oldest
  // kept turn until the final body, not the loop's trial body, fits. `tail` is newest-first, so the
  // oldest kept turn is its last element; dropping the first would duplicate a kept turn in the
  // marker and silently lose the newest.
  while (assembled.body.length > bodyBudget && tail.length > 0) {
    tail.pop();
    assembled = assemble(tail);
  }

  if (tail.length === 0) {
    // Even the newest item alone exceeded remaining space: include a truncated slice of it.
    const newest = entries[entries.length - 1]!;
    const omitted = entries.slice(1, entries.length - 1);
    const marker = truncationMarker(newest);
    const headBody = [keptFirst, ...(omitted.length > 0 ? [omittedMarker(omitted)] : [])].join(
      "\n\n",
    );
    const remaining = bodyBudget - headBody.length - marker.length - 4;
    if (remaining > 32) {
      assembled = {
        body: `${headBody}\n\n${truncateSingleEntry(newest.text, remaining)}\n\n${marker}`,
        omittedItems: omitted.length,
      };
    } else {
      // Nothing of the newest row fits, so it is omitted along with the middle.
      assembled = { body: headBody, omittedItems: omitted.length + 1 };
    }
  }

  const { body, omittedItems } = assembled;
  const includedItems = entries.length - omittedItems;
  const text = wrapHandoff(body, input.fromKind, input.toKind);

  return {
    text,
    stats: {
      includedItems,
      omittedItems,
      truncated: true,
      charCount: text.length,
      budgetChars,
    },
  };
}
