import type { ChatModelRef } from "@corral/protocol/chat";
import type {
  AgentKind,
  AgentStatus,
  ChatUnavailableReason,
  SessionId,
  SessionKind,
} from "@corral/protocol/rpc";

/** Chat cannot be served for this session; `reason` is the contract's retry hint. */
export class ChatUnavailableError extends Error {
  readonly reason: ChatUnavailableReason;

  constructor(message: string, reason: ChatUnavailableReason) {
    super(message);
    this.name = "ChatUnavailableError";
    this.reason = reason;
  }
}

/** A strict imported conversation was not found by its driver. */
export class ChatNativeSessionNotFoundError extends Error {
  readonly kind: AgentKind;

  constructor(kind: AgentKind) {
    super(`the original ${kind} conversation no longer exists`);
    this.name = "ChatNativeSessionNotFoundError";
    this.kind = kind;
  }
}

export class ChatVariantUnconfirmedError extends ChatUnavailableError {
  readonly variant: string;

  constructor(variant: string) {
    super("opencode has not confirmed this model's variants", "turn-unconfirmed");
    this.name = "ChatVariantUnconfirmedError";
    this.variant = variant;
  }
}

/** `chat.reload` was asked to reopen a frontend whose turn is still working. */
export class ChatTurnActiveError extends Error {
  constructor(message = "The agent is still working; reload it after the turn ends.") {
    super(message);
    this.name = "ChatTurnActiveError";
  }
}

/**
 * The client branched or rewound a scope generation the server has already rotated. The client's
 * row ids and epoch no longer describe the conversation it is showing, so nothing is changed.
 */
export class ChatStaleEpochError extends Error {
  constructor(message = "This conversation moved; reload it and try again.") {
    super(message);
    this.name = "ChatStaleEpochError";
  }
}

export class ChatBranchError extends Error {
  readonly code:
    | "CHAT_INVALID_BOUNDARY"
    | "CHAT_REWIND_QUEUE_PENDING"
    | "CHAT_REWIND_DELIVERY_BLOCKED";
  constructor(code: ChatBranchError["code"], message: string) {
    super(message);
    this.name = "ChatBranchError";
    this.code = code;
  }
}

/** `chat.respond` named an item that is not a request still waiting for an answer. */
export class ChatRequestUnknownError extends Error {
  readonly requestId: string;

  constructor(requestId: string) {
    super(`chat request ${requestId} is not waiting for an answer`);
    this.name = "ChatRequestUnknownError";
    this.requestId = requestId;
  }
}

/** An attachment id the sending session does not own: unknown, another session's, or deleted. */
export class ChatAttachmentUnknownError extends Error {
  readonly attachmentId: string;

  constructor(attachmentId: string) {
    super(`attachment ${attachmentId} is not part of this chat`);
    this.name = "ChatAttachmentUnknownError";
    this.attachmentId = attachmentId;
  }
}

/** A send with no text and no attachments: the agent would receive nothing. */
export class ChatMessageEmptyError extends Error {
  constructor() {
    super("A message needs text or an attachment.");
    this.name = "ChatMessageEmptyError";
  }
}

/** `chat.setModel` named a model the running frontend does not offer. */
export class ChatModelUnsupportedError extends Error {
  readonly model: ChatModelRef;

  constructor(model: ChatModelRef, detail: string) {
    super(detail);
    this.name = "ChatModelUnsupportedError";
    this.model = model;
  }
}

/** `chat.setReasoning` named a level the running frontend does not offer. */
export class ChatReasoningUnsupportedError extends Error {
  readonly level: string;

  constructor(level: string, detail: string) {
    super(detail);
    this.name = "ChatReasoningUnsupportedError";
    this.level = level;
  }
}

/** A thinking or variant choice is not offered by the selected model. */
export class ChatVariantUnsupportedError extends Error {
  readonly variant: string;

  constructor(variant: string, detail: string) {
    super(detail);
    this.name = "ChatVariantUnsupportedError";
    this.variant = variant;
  }
}

/** The remembered choice changed between the picker's preview and the click. */
export class ChatChoiceChangedError extends Error {
  constructor(message = "The remembered choice changed. Review the model and choose again.") {
    super(message);
    this.name = "ChatChoiceChangedError";
  }
}

/** A model switch succeeded, but its requested reasoning level did not. */
export class ChatModelLevelError extends Error {
  readonly model: ChatModelRef;
  readonly level: string;

  constructor(model: ChatModelRef, level: string) {
    super("The model changed, but its reasoning level could not be applied.");
    this.name = "ChatModelLevelError";
    this.model = model;
    this.level = level;
  }
}

/** A chat frontend could not be started; the session keeps its row and the reason stays visible. */
export class ChatLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatLaunchError";
  }
}

/**
 * A message certainly did not enter the agent's conversation: the agent's protocol refused it, or
 * the driver never handed it over. Anything less certain stays a plain error, because the attempt
 * may already have reached the agent.
 */
export class ChatRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChatRefusalError";
  }
}

/** pi answered a command with `success:false`: it certainly did not take that command. */
export class PiCommandError extends ChatRefusalError {
  readonly command: string;

  constructor(command: string, detail: string) {
    super(`pi refused ${command}: ${detail}`);
    this.name = "PiCommandError";
    this.command = command;
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The session a chat procedure addresses, as the session service knows it. */
export interface ChatSubject {
  sessionId: SessionId;
  /** A shell or an agent kind, including a configured `acp` entry. */
  kind: SessionKind;
  state: "running" | "stopped" | "unresumable";
}

/** A status with the time it was produced, which every `AgentStatus` carries. */
export function agentStatus(
  state: AgentStatus["state"],
  now: number,
  extra: { kind?: AgentStatus["kind"]; message?: string } = {},
): AgentStatus {
  return { state, updatedAt: now, ...extra };
}
