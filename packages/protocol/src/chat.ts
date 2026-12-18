import { z } from "zod";
import { AcpAgentId, AgentKind } from "./config.ts";

/**
 * Corral's own chat contract: the server owns the state of an agent
 * session shown as chat and streams it as one snapshot followed by sequenced events. Clients
 * render that; a provider protocol (pi's RPC mode, OpenCode or Claude Code) never leaves the
 * server's driver.
 *
 * Items have stable ids and monotonic `seq` values within a scope's `epoch`. A snapshot carries
 * the latest tail page of the timeline plus pagination metadata (`hasOlder`, `oldestSeq`); older
 * pages are fetched via `chat.history`. Later events replace an item by id, append streamed text
 * to one, or replace the session-level state. Sequence numbers are per live stream and contiguous,
 * so a client that reconnects with its last `sequence` and `epoch` asks `chat.watch({ after, epoch })`
 * and either gets the missing events or, when the epoch changed or the server no longer holds them,
 * a fresh tail snapshot. A hole in a live stream means the client must ask for a snapshot again.
 */

/** Stable id of one item in a session's chat. Reusing it replaces that item. */
export const ChatItemId = z.string().min(1);
export type ChatItemId = z.infer<typeof ChatItemId>;

/** Metadata reference to a disk-backed attachment stored under `<dataDir>/attachments/`. */
export const ChatAttachmentRef = z.object({
  id: z.string().min(1),
  mimeType: z.string().min(1),
  filename: z.string().min(1).optional(),
  byteSize: z.number().int().nonnegative(),
});
export type ChatAttachmentRef = z.infer<typeof ChatAttachmentRef>;

/** Server-observed working interval, in epoch milliseconds, on the opening prompt only. */
export const ChatTurnTiming = z.object({
  startedAt: z.number().int(),
  endedAt: z.number().int().optional(),
  outcome: z.enum(["settled", "aborted", "error"]).optional(),
});
export type ChatTurnTiming = z.infer<typeof ChatTurnTiming>;

/** Text the user sent, with optional references to disk-backed attachments. */
export const ChatUserMessage = z.object({
  kind: z.literal("user-message"),
  /** Server acceptance in epoch milliseconds, before queueing or model preparation. */
  acceptedAt: z.number().int().optional(),
  /** A steer belongs to the preceding prompt, never a new turn. */
  steer: z.literal(true).optional(),
  turn: ChatTurnTiming.optional(),
  id: ChatItemId,
  text: z.string(),
  attachments: z.array(ChatAttachmentRef).optional(),
});
export type ChatUserMessage = z.infer<typeof ChatUserMessage>;

/** A model reference: the session's current model, or one an answer reports. */
export const ChatModelRef = z.object({
  /** The provider the model belongs to; `null` when the agent does not group models by one. */
  provider: z.string().nullable(),
  id: z.string().min(1),
});
export type ChatModelRef = z.infer<typeof ChatModelRef>;

/**
 * A named OpenCode request overlay, or its native `Default`: no overlay at all. An explicit
 * `Default` is a choice and differs from an untouched variant, which the selection expresses by
 * omitting `variant` altogether.
 */
export const ChatVariantChoice = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("default") }),
  z.object({ kind: z.literal("named"), name: z.string().min(1).max(128) }),
]);
export type ChatVariantChoice = z.infer<typeof ChatVariantChoice>;

/**
 * The model and level or variant a session will use for a later turn. The level is the user's
 * explicit choice only: `null` means no explicit level (the agent's own default, whatever it is),
 * which is a different fact from an explicit `off` level and from a level nobody has reported.
 * `variant` is absent when the native variant is left alone, and present when the user chose
 * OpenCode's named variant or its explicit `Default`.
 */
export const ChatModelSelection = z.object({
  model: ChatModelRef,
  level: z.string().nullable(),
  variant: ChatVariantChoice.optional(),
});
export type ChatModelSelection = z.infer<typeof ChatModelSelection>;

/**
 * One complete structured-chat choice for a turn: which agent instance the turn runs, its pinned
 * profile revision when it has one, the full provider/model ref or a deliberate native choice
 * (`null`), and the level or variant. Variant absence means untouched; `{kind:"default"}` is an
 * explicit reset and a named entry (even one literally called `Default`) stays named.
 *
 * It is the same shape for a New Task draft, the next turn, a staged provider switch and a queued
 * message, so no path can carry less than the others. Display names are never identity.
 */
export const ChatTurnChoice = z.object({
  kind: AgentKind,
  profileId: z.string().min(1).nullable().default(null),
  profileRevision: z.string().min(1).nullable().default(null),
  acpAgentId: AcpAgentId.nullable().optional(),
  /** `null` is a deliberate native choice, not an unknown model. */
  model: ChatModelRef.nullable().default(null),
  /** `null` means no explicit level; a non-empty string is the explicit level the turn must run on. */
  level: z.string().min(1).nullable().default(null),
  variant: ChatVariantChoice.optional(),
});
export type ChatTurnChoice = z.infer<typeof ChatTurnChoice>;

/**
 * Why a selection's level or variant is stored but will not be applied. The choice itself stays in
 * `selection` and in the agent's remembered preference: `unavailable` is a fresh report that does
 * not offer it, while `unconfirmed` is a report that is loading, failed or absent, which is not
 * evidence that it was removed.
 */
export const ChatSelectionIssue = z.object({
  level: z.string().min(1).optional(),
  variant: z.string().min(1).optional(),
  reason: z.enum(["unavailable", "unconfirmed"]),
});
export type ChatSelectionIssue = z.infer<typeof ChatSelectionIssue>;

/** A message-specific variant refusal, shared by the server and composer. */
export function chatVariantMessageFailure(
  variant: string,
  reason: ChatSelectionIssue["reason"],
): string {
  return `Variant ${variant} ${reason}. Message not sent.`;
}

/**
 * One sentence for a selected model the live report has not confirmed. It is a refresh/reselection
 * cause, not a removal, so the driver, the picker and the launch picker share this definition.
 */
export const CHAT_MODEL_UNCONFIRMED =
  "The selected model was not confirmed by the running agent. Refresh the model list or choose another model.";

/** The remembered choice for a model: at most one of a level or an OpenCode variant. */
export const ChatRememberedChoice = z.object({
  level: z.string().nullable(),
  variant: ChatVariantChoice.nullable(),
});
export type ChatRememberedChoice = z.infer<typeof ChatRememberedChoice>;

/**
 * A message the server will run as a distinct turn after the running one finishes. It is not a
 * steer: nothing of it reaches the agent until that turn ends, and it carries the selection that
 * was in effect when it was queued, not the composer's later one.
 */
export const ChatQueueStatus = z.enum([
  "queued",
  "sending",
  "accepted",
  "undelivered",
  "uncertain",
  "boundary-unknown",
  "boundary-unverified",
  "uncertain-idle",
  "accepted-idle",
  "completed",
]);
export type ChatQueueStatus = z.infer<typeof ChatQueueStatus>;

/** A staged or queued provider switch target: the same complete choice shape, mapped at the edges. */
export const ChatSwitchTarget = ChatTurnChoice;
export type ChatSwitchTarget = ChatTurnChoice;

/**
 * The first turn a structured-chat launch never handed to its agent. It is kept only for a
 * definite failure before dispatch, with the exact text, files and choice the launch was made
 * with, so an explicit retry can send that turn once instead of replaying it automatically.
 */
export const ChatPendingFirstTurn = z.object({
  text: z.string(),
  attachmentIds: z.array(z.string().min(1)),
  target: ChatSwitchTarget,
  /** Why the launch failed, kept so the reason survives a server restart. */
  error: z.string(),
  /** The level came from shared memory rather than an explicit launch choice. */
  remembered: z.boolean().optional(),
});
export type ChatPendingFirstTurn = z.infer<typeof ChatPendingFirstTurn>;

export const ChatQueuedMessage = z.object({
  acceptedAt: z.number().int().optional(),
  id: ChatItemId,
  text: z.string(),
  /**
   * Attachment ids captured with the message. Resolved against `chat_attachments` again at
   * dispatch, so a queued row keeps its files across a restart without storing bytes or paths.
   */
  attachmentIds: z.array(z.string().min(1)).optional(),
  /** Resolved attachment metadata for UI display and edit/cancel/recovery restoration. */
  attachments: z.array(ChatAttachmentRef).optional(),
  /** Monotonic per-row revision incremented on edits to catch concurrent edit/dispatch races. */
  revision: z.number().int().positive().optional(),
  /** Transcript item id (`chat:queue:<id>`) associated with this row when surfaced. */
  itemId: ChatItemId.optional(),
  /** The complete choice captured when it was queued; `null` when nothing has been reported. */
  selection: ChatTurnChoice.nullable(),
  /** Present when this queued entry is a provider-switch boundary that cuts over before dispatching. */
  switchTarget: ChatSwitchTarget.optional(),
  /**
   * `queued`: the next safe boundary runs it. `sending`: delivery is being attempted.
   * `accepted`: delivery was confirmed, but its turn has not yet settled.
   * `undelivered`: it was definitely not sent, and the server will not send it on its own.
   * `uncertain`: a restart interrupted the attempt, so it may or may not have reached the agent;
   * it is never resent automatically. `boundary-unknown`: delivery was confirmed, but a stop or
   * restart prevented confirmation of the turn boundary. `boundary-unverified` means the driver
   * cannot establish which attempt a boundary belongs to. `uncertain-idle` and `accepted-idle`
   * preserve those delivery facts after a new exclusive frontend confirmed idle; they do not claim
   * how the previous turn ended. `completed` is an internal launch marker.
   */
  status: ChatQueueStatus,
});
export type ChatQueuedMessage = z.infer<typeof ChatQueuedMessage>;

/** Why the server is currently blocking new turns/sends for this session. */
export const ChatSendBlockReason = z.enum([
  "initial-pending",
  "dispatching",
  "model-pending",
  "delivery-uncertain",
  "boundary-unknown",
  "selection-issue",
]);
export type ChatSendBlockReason = z.infer<typeof ChatSendBlockReason>;

/** Explicit server-owned send-block state, kept strictly in sync with `TurnQueue.#blocked()`. */
export const ChatSendBlock = z.object({
  reason: ChatSendBlockReason,
  message: z.string().min(1),
  queueId: ChatItemId.optional(),
  itemId: ChatItemId.optional(),
});
export type ChatSendBlock = z.infer<typeof ChatSendBlock>;

/**
 * The agent's answer. `streaming` is true until the agent's final text for it arrives.
 */
export const ChatAssistantMessage = z.object({
  kind: z.literal("assistant-message"),
  /** Receipt of the final text, in epoch milliseconds; never inferred from row updates. */
  receivedAt: z.number().int().optional(),
  id: ChatItemId,
  text: z.string(),
  streaming: z.boolean(),
  /**
   * The model the agent's own message reports for this answer, absent when it reports none. It is
   * that answer's attribution, not the session's current selection.
   */
  model: ChatModelRef.optional(),
});
export type ChatAssistantMessage = z.infer<typeof ChatAssistantMessage>;

/** The agent's thinking, when it exposes it; `streaming` as on an assistant message. */
export const ChatReasoning = z.object({
  kind: z.literal("reasoning"),
  id: ChatItemId,
  text: z.string(),
  streaming: z.boolean(),
});
export type ChatReasoning = z.infer<typeof ChatReasoning>;

export const ChatToolStatus = z.enum(["running", "done", "error"]);
export type ChatToolStatus = z.infer<typeof ChatToolStatus>;

/**
 * A file change a tool call made, for the client's diff renderer. One shape for every driver:
 * the unified diff of one file, or of the whole change when the path is not known.
 */
export const ChatDiff = z.object({
  /** Path as the agent reported it; relative to the task's workspace when it gave a relative one. */
  path: z.string().nullable(),
  /** Unified diff text (`---`/`+++` headers and hunks). */
  text: z.string(),
});
export type ChatDiff = z.infer<typeof ChatDiff>;

/**
 * A call the agent made. `arguments` stays text: each tool takes its own JSON shape, and the
 * client shows it rather than acting on it. Render a call by its shape — a `diff` renders as a
 * diff, any other result as text — never by `name`, which is the driver's label for its tool and
 * changes with the agent.
 */
export const ChatToolCall = z.object({
  kind: z.literal("tool-call"),
  id: ChatItemId,
  name: z.string().min(1),
  arguments: z.string(),
  status: ChatToolStatus,
  /**
   * Result text; may carry partial output while `status` is `running` and each update replaces it
   * whole (drivers send replacements, not deltas); `null` while there is none or the tool returns
   * nothing.
   */
  output: z.string().nullable(),
  /** The change it made, when it made one; `null` for a read, a command or a failure. */
  diff: ChatDiff.nullable(),
});
export type ChatToolCall = z.infer<typeof ChatToolCall>;

/** What the agent waits for: pick one answer, confirm, type a line, or write a longer text. */
export const ChatRequestKind = z.enum(["select", "confirm", "input", "editor"]);
export type ChatRequestKind = z.infer<typeof ChatRequestKind>;

/** The answer to a user request: text or a choice, a boolean for `confirm`, `null` to dismiss. */
export const ChatAnswer = z.union([z.string(), z.boolean(), z.null()]);
export type ChatAnswer = z.infer<typeof ChatAnswer>;

/** `pending` until the user answers, dismisses, or the server stops waiting; then the item is replaced. */
export const ChatRequestStatus = z.enum(["pending", "answered", "dismissed", "expired"]);
export type ChatRequestStatus = z.infer<typeof ChatRequestStatus>;

/** Distinguishes permission prompts from general agent questions. */
export const ChatRequestCategory = z.enum(["permission", "question"]);
export type ChatRequestCategory = z.infer<typeof ChatRequestCategory>;

/** One answer a `select` offers. */
export const ChatRequestOption = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
  /** Semantic role for composer presentation (e.g. primary allow, session-scoped allow, or deny). */
  role: z.enum(["primary", "session", "destructive", "secondary"]).optional(),
});
export type ChatRequestOption = z.infer<typeof ChatRequestOption>;

/**
 * A question the agent is blocked on. It is an item like any other, so it keeps its place in the
 * timeline once answered, and `chat.respond` addresses it by `id`.
 */
export const ChatUserRequest = z.object({
  kind: z.literal("user-request"),
  id: ChatItemId,
  /** The kind of answer the agent waits for. */
  request: ChatRequestKind,
  /** Whether this request asks for a permission or is a general question. */
  category: ChatRequestCategory.optional(),
  /** Optional target object (tool, file, or resource) for a permission request. */
  target: z.string().optional(),
  /** Optional scope label (e.g. session-scoped) for a permission request. */
  scope: z.string().optional(),
  /** The short question, shown as the request's heading. */
  title: z.string(),
  /** The longer explanation the agent gave (`confirm`'s message, an `input`'s prompt); `null` if none. */
  body: z.string().nullable(),
  /** The choices of a `select`; empty for the other kinds. */
  options: z.array(ChatRequestOption),
  /** Hint text for `input`; `null` when the request has none. */
  placeholder: z.string().nullable(),
  /** Text an `editor` starts with; `null` when it starts empty. */
  prefill: z.string().nullable(),
  /**
   * Epoch milliseconds after which the server stops waiting and the request expires; `null` when
   * the driver set no deadline. The server enforces it, because an agent's own timeout is local.
   */
  expiresAt: z.number().nullable(),
  status: ChatRequestStatus,
  /**
   * What the user answered, recorded for a client that watches later; absent until `status` is
   * `answered` or `dismissed`, where `null` means the user dismissed the request.
   */
  answer: ChatAnswer.optional(),
});
export type ChatUserRequest = z.infer<typeof ChatUserRequest>;

/** A quiet line from the agent or the driver (a compaction, a retry, a status note). */
export const ChatNotice = z.object({
  kind: z.literal("notice"),
  id: ChatItemId,
  text: z.string(),
});
export type ChatNotice = z.infer<typeof ChatNotice>;

/** Something that went wrong in the session, safe to show. */
export const ChatError = z.object({
  kind: z.literal("error"),
  id: ChatItemId,
  text: z.string(),
});
export type ChatError = z.infer<typeof ChatError>;

/** A provider switch boundary within a single chat session, carrying handoff statistics. */
export const ChatProviderSwitch = z.object({
  kind: z.literal("provider-switch"),
  id: ChatItemId,
  fromKind: AgentKind,
  fromModel: ChatModelRef.nullable(),
  toKind: AgentKind,
  toModel: ChatModelRef.nullable(),
  /**
   * The configured display name at switch time, for a custom ACP agent whose label is not its
   * kind; absent for a built-in kind, whose name is the kind itself.
   */
  fromLabel: z.string().optional(),
  toLabel: z.string().optional(),
  handoff: z.object({
    includedItems: z.number().int().nonnegative(),
    omittedItems: z.number().int().nonnegative(),
    truncated: z.boolean(),
    charCount: z.number().int().nonnegative(),
  }),
  /** Present when tracking post-cutover failure and inline retry state. */
  status: z.enum(["switched", "failed"]).optional(),
  error: z.string().optional(),
});
export type ChatProviderSwitch = z.infer<typeof ChatProviderSwitch>;

export const ChatSubagentOrigin = z.enum(["provider_native", "corral_managed"]);
export type ChatSubagentOrigin = z.infer<typeof ChatSubagentOrigin>;

export const ChatSubagentResultItem = z.object({
  kind: z.literal("subagent-result"),
  id: ChatItemId,
  subagentId: z.string(),
  origin: ChatSubagentOrigin,
  agentKind: AgentKind,
  title: z.string().nullable(),
  model: z.string().nullable().optional(),
  status: z.enum(["completed", "failed", "canceled"]),
  endedAt: z.number().int().nonnegative().nullable(),
  resultPreview: z.string().nullable(),
  timestamp: z.number().int().nonnegative().optional(),
});
export type ChatSubagentResultItem = z.infer<typeof ChatSubagentResultItem>;

export const ChatItem = z.discriminatedUnion("kind", [
  ChatUserMessage,
  ChatAssistantMessage,
  ChatReasoning,
  ChatToolCall,
  ChatUserRequest,
  ChatNotice,
  ChatError,
  ChatProviderSwitch,
  ChatSubagentResultItem,
]);
export type ChatItem = z.infer<typeof ChatItem>;

/**
 * The current turn. `settled` is the agent's "the run will not continue by itself"; `aborted`
 * means the user stopped it; `error` means the turn failed and an `error` item says why.
 */
export const ChatTurnState = z.enum(["idle", "working", "settled", "aborted", "error"]);
export type ChatTurnState = z.infer<typeof ChatTurnState>;

/** One entry of the session's model list, with what the UI shows for it. */
export const ChatModel = ChatModelRef.extend({
  /** Display name; equals `id` when the agent has no separate one. */
  name: z.string().min(1),
  /** Human-readable provider name from the agent catalog; clients fall back to `provider`. */
  providerName: z.string().min(1).optional(),
  /** Absent when unknown; an empty array means the model has no selectable reasoning levels. */
  reasoningLevels: z.array(z.string()).optional(),
  /**
   * Named request overlays the agent offers for this model. `Default` is always offered by agents
   * whose control is a variant and is not repeated here; a custom variant named `Default` remains
   * a named entry.
   */
  variants: z.array(z.string()).optional(),
  /**
   * Retained from an earlier live read that the latest successful list did not include. It is
   * useful to keep visible while a plugin list settles, but it is not confirmation: a choice on it
   * must be refreshed before dispatch.
   */
  stale: z.boolean().optional(),
});
export type ChatModel = z.infer<typeof ChatModel>;

/**
 * How full the session's context window is, as the agent itself reports it. `maxTokens` is
 * `null` when the agent reports tokens but no window: the reading is still the agent's, so the
 * client shows the count without a percentage instead of inventing a limit.
 */
export const ChatContextUsage = z.object({
  /** Tokens the conversation's next request carries, as the agent reported them. */
  usedTokens: z.number().int().nonnegative(),
  /** The window those tokens are measured against; `null` when the agent reported none. */
  maxTokens: z.number().int().positive().nullable(),
});
export type ChatContextUsage = z.infer<typeof ChatContextUsage>;

/** One slash command advertised by an agent runtime (without the leading `/`). */
export const AgentCommandItem = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  argumentHint: z.string().optional(),
});
export type AgentCommandItem = z.infer<typeof AgentCommandItem>;

/** One user-invocable skill advertised by an agent runtime (referenced as `$name`). */
export const AgentSkillItem = z.object({
  name: z.string().min(1),
  displayName: z.string().optional(),
  description: z.string().optional(),
  scope: z.enum(["user", "project", "plugin", "system"]).optional(),
  userInvocationOnly: z.boolean().optional(),
});
export type AgentSkillItem = z.infer<typeof AgentSkillItem>;

/** Everything about a session that is not one item of its timeline. */
export const ChatWaitingOnSubagents = z.object({
  startedAt: z.number().int().nonnegative(),
  subagentIds: z.array(z.string()).min(1),
});
export type ChatWaitingOnSubagents = z.infer<typeof ChatWaitingOnSubagents>;

export const ChatSessionState = z.object({
  waitingOnSubagents: ChatWaitingOnSubagents.nullable().optional(),
  turn: ChatTurnState,
  /**
   * Epoch milliseconds when the turn entered `working`, or `null` before the first turn. The
   * server stamps it where the turn changes, so a client that opens mid-turn measures from the
   * turn's real start rather than from the mount.
   */
  turnStartedAt: z.number().nullable(),
  /**
   * Epoch milliseconds when the turn left `working`, or `null` while it runs and before the first
   * turn. The state describes the current turn, so only the last settled turn carries an end.
   */
  turnEndedAt: z.number().nullable(),
  /** Messages sent to steer the turn the agent is working on, in send order. */
  steering: z.array(z.string()),
  /**
   * Texts of the messages that will run after the current turn, in queue order. The server owns
   * this queue; a driver's own follow-up queue is not used. It is the readable form of `queue`.
   */
  followUp: z.array(z.string()),
  /**
   * The messages queued for later turns with the selections they captured. Absent on a stream
   * recorded before the queue became the server's.
   */
  queue: z.array(ChatQueuedMessage).optional(),
  /**
   * Present when server invariants block new turns/sends; `null` when sending is allowed.
   * Kept strictly in sync with `TurnQueue.#blocked()` (`uncertain-idle` and `accepted-idle` do
   * not block).
   */
  sendBlocked: ChatSendBlock.nullable().optional(),
  /**
   * The model in effect, as the driver confirmed it. It is not the composer's choice: `selection`
   * is the choice for a later turn, and this is what a running turn or an answer actually used.
   */
  model: ChatModel.nullable(),
  /** Every model the driver offers for a switch; includes `model`. */
  models: z.array(ChatModel),
  /** Freshness of a separately discovered live model catalog; absent when not reported. */
  modelsStatus: z.enum(["loading", "ready", "error"]).optional(),
  /** The reasoning level in effect; `null` when the driver has none or has not reported one. */
  reasoning: z.string().nullable(),
  /**
   * The OpenCode variant in effect. Absent when the driver has not reported one, `null` when the
   * native session is on its explicit `Default`, and a name for a named variant. It is distinct
   * from `selection.variant`, which is the next turn's choice.
   */
  variant: z.string().nullable().optional(),
  /** A model-only next-turn choice's native default; this is not the active turn's effort. */
  reasoningDefault: z
    .object({
      model: ChatModelRef,
      source: z.enum(["configured", "model", "unknown"]),
      level: z.string().nullable(),
    })
    .optional(),
  /**
   * The model and level chosen for the next turn, or `null` before any choice. It is kept per
   * session, survives a restart, and is applied at a turn boundary: a running turn keeps `model`
   * and `reasoning`. Absent on a stream recorded before the server owned this choice.
   */
  selection: ChatModelSelection.nullable().optional(),
  /**
   * The part of `selection` the live driver has not confirmed, when there is one. While present the
   * server will not start a turn on that level: a send is refused rather than delivered on a level
   * the user did not choose. The stored preference and `selection` are not cleared by it.
   */
  selectionIssue: ChatSelectionIssue.nullable(),
  /**
   * A provider target staged in the composer for the next message. It is durable and distinct from
   * the running provider and from `selection`; a send uses it, while an untouched composer leaves
   * the running turn and its choice alone.
   */
  stagedSwitch: ChatSwitchTarget.nullable().optional(),
  /** Levels the driver accepts, in its order; empty when it has none. */
  reasoningLevels: z.array(z.string()),
  /** State of the current model's level discovery, when the driver reports it separately. */
  reasoningStatus: z.enum(["loading", "ready", "error"]).optional(),
  /** A model-and-level operation is in progress; streamed state may show its partial result. */
  modelSelectionPending: z.boolean().optional(),
  /**
   * The session's context-window usage as the agent last reported it; `null` until it reports one,
   * and for a driver whose protocol carries no usage. It is session state rather than a timeline
   * item: a compaction replaces the reading instead of adding a row to the transcript.
   */
  context: ChatContextUsage.nullable(),
  /** Live slash commands advertised by the running driver; absent until reported. */
  commands: z.array(AgentCommandItem).optional(),
  /** Live user-invocable skills advertised by the running driver; absent until reported. */
  skills: z.array(AgentSkillItem).optional(),
});
export type ChatSessionState = z.infer<typeof ChatSessionState>;

/**
 * A provider-native or Corral-managed child conversation in its own `chat_scopes` row. The
 * descriptor is stored on the scope, so `chat.subagents` answers without a live driver. `id` is
 * the child's stable identity: a Claude task's spawning tool-use id, an OpenCode child session id.
 */
export const ChatSubagentDescriptor = z.object({
  id: z.string().min(1),
  parentSubagentId: z.string().min(1).nullable(),
  origin: ChatSubagentOrigin,
  kind: AgentKind,
  runId: z.string().min(1).nullable(),
  toolCallId: z.string().min(1).nullable(),
  title: z.string().min(1).nullable(),
  subtitle: z.string().min(1).nullable(),
  status: z.enum(["running", "waiting", "completed", "failed", "canceled"]),
  startedAt: z.number().int().nonnegative().nullable().optional(),
  endedAt: z.number().int().nonnegative().nullable().optional(),
  resultPreview: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  stoppable: z.boolean().optional(),
  /** Working directory of a Corral-managed subagent (its isolated worktree or the shared workspace). */
  cwd: z.string().min(1).nullable().optional(),
  /** Git branch of an isolated Corral-managed subagent worktree, or `null` when shared. */
  branch: z.string().min(1).nullable().optional(),
  /** Count of pending `user-request` items awaiting user input in this child scope. */
  pendingRequestCount: z.number().int().nonnegative().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type ChatSubagentDescriptor = z.infer<typeof ChatSubagentDescriptor>;

/** One change to a session's chat, in sequence order. */
export const ChatEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("item"),
    /**
     * The new item, or the replacement of the one with the same id. A new item is always appended;
     * a replacement keeps its place, and the snapshot's order is authoritative.
     */
    item: ChatItem,
  }),
  z.object({
    type: z.literal("delta"),
    /**
     * The assistant message or reasoning item the text appends to. A delta whose item is missing
     * or of another kind is a hole in the client's state, so the client must resnapshot.
     */
    itemId: ChatItemId,
    text: z.string(),
  }),
  z.object({
    type: z.literal("remove"),
    /** The item retired from the transcript; a client removes it if it holds it. */
    itemId: ChatItemId,
  }),
  z.object({
    type: z.literal("state"),
    /** Patch only a loaded prompt: a paged-out opener must not be appended at the tail. */
    turnUpdate: z.object({ itemId: ChatItemId, turn: ChatTurnTiming }).optional(),
    /** Replaces the whole session state; it is small and never partial. */
    state: ChatSessionState,
  }),
  z.object({
    type: z.literal("subagent"),
    /** A child conversation was created or changed; replaces the descriptor with the same `id`. */
    subagent: ChatSubagentDescriptor,
  }),
]);
export type ChatEvent = z.infer<typeof ChatEvent>;

/** One persisted or live timeline item paired with its monotonic display/paging sequence. */
export const ChatSequencedItem = z.object({
  seq: z.number().int().positive(),
  item: ChatItem,
});
export type ChatSequencedItem = z.infer<typeof ChatSequencedItem>;

/** The tail of a timeline at one stream sequence, the starting point of a watch. */
export const ChatSnapshot = z.object({
  /** Scope generation token; rotated on rewind or full replacement. */
  epoch: z.string().min(1),
  /** The last stream sequence the snapshot covers; the next event is `sequence + 1`. */
  sequence: z.number().int().nonnegative(),
  state: ChatSessionState,
  /** The latest tail page of the timeline, oldest first. */
  items: z.array(ChatSequencedItem),
  /** Whether older items exist in SQLite before `oldestSeq`. */
  hasOlder: z.boolean(),
  /** Lowest `seq` included in `items`, or `null` when `items` is empty. */
  oldestSeq: z.number().int().positive().nullable(),
  /**
   * The session's child conversations. A subagent snapshot carries none of its own; the main
   * snapshot is where a client learns which children exist.
   */
  subagents: z.array(ChatSubagentDescriptor),
});
export type ChatSnapshot = z.infer<typeof ChatSnapshot>;

/** What `chat.watch` yields: a snapshot when it starts (or when it cannot replay), else events. */
export const ChatStreamMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), snapshot: ChatSnapshot }),
  z.object({
    type: z.literal("event"),
    /** One more than the sequence before it, starting at 1. A hole means the client must resnapshot. */
    sequence: z.number().int().positive(),
    event: ChatEvent,
  }),
]);
export type ChatStreamMessage = z.infer<typeof ChatStreamMessage>;

/**
 * One agent's chat driver and what it can do, as declared by the driver (protocol 10). It is data,
 * not a runtime question to the agent: the UI enables a control from it instead of offering one
 * that would be refused. `steer`/`followUp` are the two modes of `chat.send` while a turn runs: a
 * follow-up is Corral's queue and runs as a later turn, and `followUp` says this build offers that
 * mode for the agent. `approvals` says whether the agent's requests arrive as user requests,
 * `modelSwitch` and `reasoningLevels` whether `chat.setModel`/`chat.setReasoning` have anything to
 * offer.
 */
export const ChatDriverCapabilities = z.object({
  kind: AgentKind,
  steer: z.boolean(),
  followUp: z.boolean(),
  approvals: z.boolean(),
  modelSwitch: z.boolean(),
  modelRefresh: z.boolean().optional(),
  reasoningLevels: z.boolean(),
  /** Whether the model control is OpenCode's named variant or `Default`, not a thinking level. */
  variants: z.boolean().optional(),
  /** Whether this driver accepts chat attachments. */
  attachments: z.boolean().optional(),
  /** Whether this driver advertises `/` slash commands. */
  slashCommands: z.boolean().optional(),
  /** Whether this driver advertises `$` skills. */
  skills: z.boolean().optional(),
});
export type ChatDriverCapabilities = z.infer<typeof ChatDriverCapabilities>;
