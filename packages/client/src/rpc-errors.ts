import type { ChatUnavailableReason } from "@corral/protocol/rpc";
import {
  agentDisabled,
  profileChanged,
  profileMissing,
  agentChatUnsupported,
} from "./launch-messages.ts";

/**
 * The typed errors of the contract (`rpc.ts`) that the UI explains in its own words. Matched by
 * shape rather than `instanceof`: a browser can hold more than one copy of the client package,
 * which is why oRPC itself carries a `Symbol.hasInstance` workaround, and `launch-error.ts`
 * already matches by shape.
 */
function definedError(error: unknown): { code: string; data: unknown } | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if (Reflect.get(error, "defined") !== true) return undefined;
  const code = Reflect.get(error, "code");
  return typeof code === "string" ? { code, data: Reflect.get(error, "data") } : undefined;
}

function field(data: unknown, key: string): unknown {
  return typeof data === "object" && data !== null ? Reflect.get(data, key) : undefined;
}

/**
 * The auth refusal behind an error, if any. Kept separate from domain errors and from
 * `procedureMissing`: a retry or another procedure cannot fix a missing scope or a revoked caller.
 */
export function authFailure(error: unknown): "UNAUTHORIZED" | "FORBIDDEN" | undefined {
  const code = definedError(error)?.code;
  return code === "UNAUTHORIZED" || code === "FORBIDDEN" ? code : undefined;
}

/** Why a chat call was refused, for a caller deciding whether a retry can help. */
export function chatUnavailableReason(error: unknown): ChatUnavailableReason | undefined {
  const defined = definedError(error);
  if (defined?.code !== "CHAT_UNAVAILABLE") return undefined;
  const reason = field(defined.data, "reason");
  return reason === "no-driver" ||
    reason === "not-started" ||
    reason === "exited" ||
    reason === "turn-unconfirmed"
    ? reason
    : undefined;
}

/** The files that block removing a task's worktree, when that is why the call failed. */
export function dirtyWorktreeFiles(error: unknown): string[] | undefined {
  const defined = definedError(error);
  if (defined?.code !== "WORKTREE_DIRTY") return undefined;
  const files = field(defined.data, "files");
  return Array.isArray(files) ? files.map(String) : [];
}

function providerName(data: unknown): string {
  return field(data, "provider") === "gitlab" ? "GitLab" : "GitHub";
}

/**
 * Whether the server does not know the procedure at all: a daemon from before the slice that added
 * it answers with oRPC's own undefined `NOT_FOUND`, which is not one of the contract's errors. The
 * UI says the action is unavailable rather than showing it as a failed write.
 */
export function procedureMissing(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "defined") !== true &&
    Reflect.get(error, "code") === "NOT_FOUND"
  );
}

/** A sentence for the user. Git's own message is shown as it is: it is written for people. */
/** Why an import waits: the conversation is open in another process and would be written twice. */
export function importBusyReason(kind: string): string {
  return `The ${kind} conversation is still running. Finish or stop it in the external CLI, then retry.`;
}

export function describeError(error: unknown): string {
  const defined = definedError(error);
  if (defined) {
    const { code, data } = defined;
    switch (code) {
      case "NOT_A_GIT_REPOSITORY":
        return `${String(field(data, "path"))} is not inside a git repository.`;
      case "PROJECT_EXISTS":
        return "This repository is already added.";
      case "MODEL_PREFERENCES_CONFIG_INVALID":
        return "Could not read model preferences. Check models.json before saving.";
      case "MODEL_PREFERENCES_CHANGED":
        return "Model preferences changed. Reload them before saving.";
      case "CONFIG_CHANGED":
        return "The config file changed. Review it and try again.";
      case "CONFIG_INVALID":
        return String(field(data, "message"));
      case "CONFIG_VALIDATION_FAILED": {
        const problems = field(data, "problems");
        const first =
          Array.isArray(problems) && typeof problems[0] === "object" && problems[0] !== null
            ? field(problems[0], "message")
            : undefined;
        return typeof first === "string" ? first : "The config file did not pass validation.";
      }
      case "CHAT_INVALID_BOUNDARY":
      case "CHAT_REWIND_QUEUE_PENDING":
      case "CHAT_REWIND_DELIVERY_BLOCKED":
      case "STALE_EPOCH":
      case "TURN_ACTIVE":
      case "GIT_FAILED":
      case "DIRECTORY_UNREADABLE":
        return String(field(data, "message"));
      case "PROJECT_NOT_FOUND":
        return "This project no longer exists.";
      case "TASK_NOT_FOUND":
        return "This task no longer exists.";
      case "NOT_FOUND": {
        // Device and domain lookups carry their own sentence; a terminal's `NOT_FOUND` does not.
        const message = field(data, "message");
        return typeof message === "string" ? message : "This terminal no longer exists.";
      }
      case "SESSION_NOT_FOUND":
        return "This session no longer exists.";
      case "CHAT_UNAVAILABLE":
        // The server's own sentence; the RPC message is only the code.
        return String(field(data, "message"));
      case "CHAT_ATTACHMENT_UNKNOWN":
        return "An attached file is no longer available. Attach it again.";
      case "CHAT_REQUEST_UNKNOWN":
        return "This request is no longer waiting for an answer.";
      case "UNAUTHORIZED":
        return "Your session is no longer authorized. Sign in again.";
      case "FORBIDDEN":
        return "You do not have permission to perform this action.";
      case "IMPORT_UNSUPPORTED":
      case "IMPORT_SOURCE_READ_FAILED":
      case "IMPORT_SESSION_UNRESUMABLE":
      case "IMPORT_HISTORY_UNREADABLE":
      case "IMPORT_CANDIDATE_STALE":
        return String(field(data, "message"));
      case "NATIVE_SESSION_NOT_FOUND":
        return `The original ${String(field(data, "kind"))} conversation no longer exists. Corral kept the saved history; start a new task to continue elsewhere.`;
      case "IMPORT_SOURCE_BUSY":
        return importBusyReason(String(field(data, "kind")));
      case "IMPORT_WORKTREE_IN_USE": {
        const title = field(data, "taskTitle");
        return `${typeof title === "string" ? `"${title}"` : "Another task"} already uses that worktree. Open that task instead.`;
      }
      case "ALREADY_RUNNING":
        return "This session is already running.";
      case "AGENT_NOT_FOUND": {
        const command = String(field(data, "command"));
        // A `[agents.<kind>].command` is an absolute path (on either separator), so PATH is not
        // where it was looked for; the server's own `isAbsolute` is the authority.
        return /[\\/]/.test(command)
          ? `${command} is not an executable the server can run.`
          : `${command} was not found on the server's PATH.`;
      }
      case "AGENT_DISABLED":
        return agentDisabled(String(field(data, "kind")));
      case "CHAT_MODEL_UNSUPPORTED":
        return `The agent does not offer the model ${String(field(field(data, "model"), "id"))}.`;
      case "CHAT_REASONING_UNSUPPORTED":
        return `The agent has no reasoning level "${String(field(data, "level"))}".`;
      case "CHAT_VARIANT_UNSUPPORTED":
        return `The agent has no variant "${String(field(data, "variant"))}".`;
      case "CHAT_CHOICE_CHANGED":
        return "The remembered choice changed. Review the model and choose again.";
      case "CHAT_MODEL_LEVEL_PARTIAL":
        return `The model changed to ${String(field(field(data, "model"), "id"))}, but reasoning "${String(field(data, "level"))}" could not be applied.`;
      case "LAUNCH_PROFILE_CHANGED":
        return profileChanged(String(field(data, "id")));
      case "LAUNCH_PROFILE_UNKNOWN":
        return profileMissing(String(field(data, "id")));
      case "AGENT_CHAT_UNSUPPORTED":
        return agentChatUnsupported(String(field(data, "kind")));
      case "LAUNCH_PROFILE_REVISION_UNSUPPORTED":
        return "A pinned profile revision requires a selected profile.";
      case "HAS_LIVE_TERMINALS":
        return "The project has tasks with running terminals. Close them first.";
      case "BAD_REQUEST":
      case "CONFLICT":
        return String(field(data, "message"));
      case "WORKTREE_DIRTY":
        return "The worktree has local changes, including ignored files.";
      // Local links in chat: the path refusals say why, so a click that fails is not a mystery.
      case "FILE_OUTSIDE_WORKSPACE":
        return `${String(field(data, "path"))} is outside this task's workspace.`;
      case "FILE_NOT_FOUND":
        return `${String(field(data, "path"))} does not exist any more.`;
      case "FILE_IS_DIRECTORY":
        return `${String(field(data, "path"))} is a directory, not a file.`;
      case "FILE_TOO_LARGE":
        return `${String(field(data, "path"))} is too large to preview (${String(field(data, "size"))} bytes).`;
      case "FILE_TYPE_UNSUPPORTED":
        return `${String(field(data, "path"))} is not an image or a video.`;
      case "FILE_UNREADABLE":
        return `${String(field(data, "path"))} could not be read.`;
      case "FILE_CHANGED":
        return `${String(field(data, "path"))} changed while Corral was reading it. Try again.`;
      case "EDITOR_UNSET":
        return String(field(data, "reason"));
      case "EDITOR_NOT_FOUND":
        return `${String(field(data, "command"))} is not an executable the server can run.`;
      case "ISSUE_URL_INVALID":
        return String(field(data, "message"));
      case "ISSUE_PROVIDER_REQUIRED":
        return `Choose whether ${String(field(data, "host"))} runs GitHub or GitLab.`;
      case "ISSUE_HOST_UNTRUSTED":
        return `${String(field(data, "host"))} is not a configured ${providerName(data)} host for this project. Add it as a git remote or set ${field(data, "provider") === "gitlab" ? "GITLAB_HOST" : "GH_HOST"} on the server, or create the task manually.`;
      case "ISSUE_UNSUPPORTED_PORT":
        return `GitHub issues on a nonstandard port are not supported. Use a standard host or create the task manually.`;
      case "ISSUE_CLI_MISSING":
        return `${String(field(data, "command"))} was not found on the server's PATH.`;
      case "ISSUE_AUTH_REQUIRED":
        return `The server's ${providerName(data)} CLI is not logged in for this host.`;
      case "ISSUE_FETCH_TIMEOUT":
        return "Reading the issue timed out. You can create the task without its metadata.";
      case "ISSUE_RESPONSE_INVALID":
        return "The issue tool returned something Corral could not read.";
      case "ISSUE_FETCH_FAILED":
        return String(field(data, "message"));
      // The Changes tab's writes (C6): each refusal names what the user confirmed and what the
      // server found, so the dialog can say why it did not run.
      case "CHANGES_REMOTE_MISMATCH":
        return `The remote ${String(field(data, "remote"))} is no longer ${String(field(data, "confirmed"))}; it is ${String(field(data, "actual"))}. Reload the tab and confirm the new one.`;
      case "CHANGES_NO_REMOTE":
        return `No remote would take the branch ${String(field(data, "branch"))}. Add a remote, or set branch.<name>.remote.`;
      case "CHANGES_BRANCH_MISMATCH": {
        const actual = field(data, "actual");
        return `The workspace is on ${typeof actual === "string" ? actual : "a detached HEAD"}, not the confirmed ${String(field(data, "confirmed"))}.`;
      }
      case "CHANGES_NOTHING_STAGED":
        return "Nothing is staged: select files to commit first.";
      case "CHANGES_EMPTY_MESSAGE":
        return "A commit needs a message.";
      case "CHANGES_PUSH_REQUIRED":
        return `${String(field(data, "remote"))} has no branch ${String(field(data, "branch"))} yet. Push it first.`;
      case "CHANGES_CLI_MISSING":
        return `${String(field(data, "command"))} was not found on the server's PATH.`;
      case "CHANGES_AUTH_REQUIRED":
        return `The server's ${providerName(data)} CLI is not logged in for this host.`;
      case "CHANGES_CLI_FAILED":
        return String(field(data, "message"));
      case "CHANGES_RESPONSE_INVALID":
        return `The ${providerName(data)} CLI returned something Corral could not read.`;
    }
  }
  const attachment = attachmentUploadErrorOf(error);
  if (attachment !== undefined) {
    return describeAttachmentUploadError(attachment).description;
  }
  const raw = rawMessageOf(error);
  if (isRawNetworkError(raw)) {
    return "The request did not complete.";
  }
  return raw;
}

export type ChatErrorLimitKind = "rate-limit" | "quota" | "context";

export interface DescribedChatError {
  readonly title: string;
  readonly description: string;
  readonly details?: string;
  readonly code?: string;
  readonly retryable?: boolean;
  readonly limitKind?: ChatErrorLimitKind;
}

export interface DescribeChatErrorContext {
  /** Short verb phrase describing what was attempted, e.g. `"upload"`, `"send message"`. */
  readonly operation?: string;
  /** Target object of the operation, e.g. a filename or task title. */
  readonly subject?: string;
}

interface AttachmentUploadErrorShape {
  readonly code:
    | "network"
    | "too-large"
    | "unsupported-type"
    | "unauthorized"
    | "forbidden"
    | "server";
  readonly fileName: string;
  readonly details: string;
  readonly status?: number;
  readonly limitBytes?: number;
}

function isAttachmentErrorCode(code: unknown): code is AttachmentUploadErrorShape["code"] {
  return (
    code === "network" ||
    code === "too-large" ||
    code === "unsupported-type" ||
    code === "unauthorized" ||
    code === "forbidden" ||
    code === "server"
  );
}

function attachmentUploadErrorOf(error: unknown): AttachmentUploadErrorShape | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = Reflect.get(error, "code");
  const fileName = Reflect.get(error, "fileName");
  const details = Reflect.get(error, "details");
  if (!isAttachmentErrorCode(code) || typeof fileName !== "string" || typeof details !== "string") {
    return undefined;
  }
  const status = Reflect.get(error, "status");
  const limitBytes = Reflect.get(error, "limitBytes");
  return {
    code,
    fileName,
    details,
    ...(typeof status === "number" ? { status } : {}),
    ...(typeof limitBytes === "number" ? { limitBytes } : {}),
  };
}

/** Formats a byte cap in human-readable units (MiB, KiB, or bytes). */
export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mib = bytes / (1024 * 1024);
    return `${Number.isInteger(mib) ? String(mib) : mib.toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    const kib = bytes / 1024;
    return `${Number.isInteger(kib) ? String(kib) : kib.toFixed(1)} KiB`;
  }
  return `${bytes} bytes`;
}

function describeAttachmentUploadError(error: AttachmentUploadErrorShape): DescribedChatError {
  switch (error.code) {
    case "too-large": {
      const limit =
        error.limitBytes === undefined
          ? ""
          : ` Maximum size is ${formatByteLimit(error.limitBytes)}.`;
      return {
        title: "File is too large",
        description: `Could not upload ${error.fileName}.${limit}`,
        details: error.details,
        code: "attachment_too_large",
        retryable: false,
      };
    }
    case "unsupported-type":
      return {
        title: "Unsupported file type",
        description: `Could not upload ${error.fileName}: this file type is not supported.`,
        details: error.details,
        code: "unsupported_media_type",
        retryable: false,
      };
    case "unauthorized":
      return {
        title: "Sign-in required",
        description: `Your session is no longer authorized. Sign in again to upload ${error.fileName}.`,
        details: error.details,
        code: "UNAUTHORIZED",
        retryable: false,
      };
    case "forbidden":
      return {
        title: "Permission denied",
        description: `You do not have permission to upload ${error.fileName}.`,
        details: error.details,
        code: "FORBIDDEN",
        retryable: false,
      };
    case "network":
      return {
        title: "Upload failed",
        description: `Could not upload ${error.fileName}.`,
        details: error.details,
        code: "NETWORK_ERROR",
        retryable: true,
      };
    case "server":
      return {
        title: "Upload failed",
        description: `Could not upload ${error.fileName}.`,
        details: error.details,
        code: "SERVER_ERROR",
        retryable: true,
      };
    default:
      return {
        title: "Upload failed",
        description: `Could not upload ${error.fileName}.`,
        details: error.details,
        code: "SERVER_ERROR",
        retryable: true,
      };
  }
}

const RAW_NETWORK_ERROR_PATTERN =
  /^(?:TypeError:\s*)?(?:Failed to fetch|NetworkError\b|Load failed|fetch failed|The Internet connection appears to be offline)/i;

function isRawNetworkError(message: string): boolean {
  return RAW_NETWORK_ERROR_PATTERN.test(message.trim());
}

const CONTEXT_LIMIT_PATTERN =
  /\b(context[ _-]?(length|window|limit)|maximum context|too many tokens|prompt is too long|exceeds.*context|context_length_exceeded)\b/i;

const QUOTA_LIMIT_PATTERN =
  /\b(insufficient_quota|quota[ _-]?exceeded|billing|credit balance|out of credits|usage limit)\b/i;

const RATE_LIMIT_PATTERN = /\b(rate[ _-]?limit|too many requests|429|overloaded_error)\b/i;

function classifyLimitError(message: string): DescribedChatError | undefined {
  if (CONTEXT_LIMIT_PATTERN.test(message)) {
    return {
      title: "Context limit reached",
      description:
        "This conversation exceeded the model's context window. Start a new chat or shorten the input.",
      details: message,
      code: "CONTEXT_LIMIT",
      retryable: false,
      limitKind: "context",
    };
  }
  if (QUOTA_LIMIT_PATTERN.test(message)) {
    return {
      title: "Usage quota reached",
      description: "The provider reported that your usage quota is exhausted.",
      details: message,
      code: "QUOTA_EXCEEDED",
      retryable: false,
      limitKind: "quota",
    };
  }
  if (RATE_LIMIT_PATTERN.test(message)) {
    return {
      title: "Rate limit reached",
      description: "The provider is temporarily rate-limiting requests.",
      details: message,
      code: "RATE_LIMITED",
      retryable: true,
      limitKind: "rate-limit",
    };
  }
  return undefined;
}

function rawMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function operationSummary(context?: DescribeChatErrorContext): string {
  const op = context?.operation?.trim();
  const subject = context?.subject?.trim();
  if (op && subject) return `Could not ${op} ${subject}.`;
  if (op) return `Could not ${op}.`;
  if (subject) return `The action for ${subject} did not complete.`;
  return "The request did not complete.";
}

/**
 * Produces a structured, user-safe error description for chat UI surfaces (toasts, inline errors,
 * and notices). Raw technical strings such as `"Failed to fetch"` are placed in `details` rather
 * than shown as the sole user-facing message.
 */
export function describeChatError(
  error: unknown,
  context?: DescribeChatErrorContext,
): DescribedChatError {
  const attachment = attachmentUploadErrorOf(error);
  if (attachment !== undefined) {
    return describeAttachmentUploadError(attachment);
  }

  const defined = definedError(error);
  if (defined !== undefined) {
    const { code } = defined;
    if (code === "CHAT_REQUEST_UNKNOWN") {
      return {
        title: "Request no longer open",
        description: "This request was already resolved or expired.",
        code,
        retryable: false,
      };
    }
    if (code === "UNAUTHORIZED") {
      return {
        title: "Sign-in required",
        description: "Your session is no longer authorized. Sign in again.",
        code,
        retryable: false,
      };
    }
    if (code === "FORBIDDEN") {
      return {
        title: "Permission denied",
        description: "You do not have permission to perform this action.",
        code,
        retryable: false,
      };
    }
    const description = describeError(error);
    const limit = classifyLimitError(description);
    if (limit !== undefined) {
      return { ...limit, code };
    }
    return {
      title: context?.operation ? `Could not ${context.operation}` : "Action failed",
      description,
      code,
    };
  }

  const raw = rawMessageOf(error);
  if (isRawNetworkError(raw)) {
    return {
      title: context?.operation ? `Could not ${context.operation}` : "Request failed",
      description: operationSummary(context),
      details: raw,
      code: "NETWORK_ERROR",
      retryable: true,
    };
  }

  const limit = classifyLimitError(raw);
  if (limit !== undefined) {
    return limit;
  }

  return {
    title: context?.operation ? `Could not ${context.operation}` : "Action failed",
    description: raw.length > 0 ? raw : operationSummary(context),
  };
}
