import type {
  ChatAnswer,
  ChatAttachmentRef,
  ChatDriverCapabilities,
  ChatModelRef,
  ChatModelSelection,
  ChatSessionState,
} from "@corral/protocol/chat";
import type { AgentKind, AgentStatus, ChatSendMode } from "@corral/protocol/rpc";
import type { ChatNativeHistory } from "./chat-reconcile.ts";
import type { ChatSubagentHost } from "./subagent-host.ts";
import type { ChatTimeline } from "./timeline.ts";

/**
 * What a driver declares about itself, as `chat.capabilities` reports it (`ChatDriverCapabilities`
 * adds the kind). It is data, not a question to the agent at runtime: the UI enables or disables a
 * control from it instead of offering one whose call would be refused. A driver that cannot steer,
 * for example, sets `steer: false` and the composer hides the mode.
 */
export type ChatDriverDeclaration = Omit<ChatDriverCapabilities, "kind">;

/**
 * The deadlines the service shares with every driver. They bound supervision, not a provider
 * protocol: a dialog the server stops waiting for, a start-up that has to answer, and the grace a
 * child gets after a stop before its process group is killed. Tests shorten them; production runs
 * the defaults `ChatService` owns.
 */
export interface ChatTimeouts {
  /** A user request the server stops waiting for; the agent's own timeout may be shorter. */
  dialogTimeoutMs: number;
  /** How long a driver gets to report its session state before the frontend is failed. */
  readyTimeoutMs: number;
  /** How long the child gets to exit after a stop request before its group is killed. */
  exitGraceMs: number;
}

/**
 * What the service resolves before any driver exists: everything a launch knows that is not the
 * agent's own argv. A driver never sees the session row, the profile or the task.
 */
export interface ChatLaunchRequest {
  sessionId: string;
  /** Which registered driver runs this session; the registry refuses a kind without one. */
  kind: AgentKind;
  /** Which configured `acpAgents.<id>` this launch runs, for `kind: "acp"`; absent otherwise. */
  acpAgentId?: string | undefined;
  /** The agent executable to run, already resolved from `agents.<kind>.command` or `PATH`. */
  command: string;
  cwd: string;
  /** The launch environment, exactly as a terminal launch of this session would get it. */
  env: Record<string, string>;
  /**
   * The instance's own argv, already accepted by its runtime's policy. It stands before every
   * Corral- or driver-owned flag, the same order native model discovery uses; a driver with no
   * seam for extra flags never reaches here because the session launch refuses the instance.
   */
  instanceArgs?: readonly string[];
  /** The native model and provider a profile or the user chose; `null` where neither is set. */
  model: string | null;
  provider: string | null;
  /** Exact catalog model selected for a new chat, when its launch flag may be ambiguous. */
  expectedModel?: ChatModelRef | undefined;
  /**
   * The profile this session was started with, for the thinking choice remembered per agent,
   * profile and model; `null` for a bare model choice. It is part of the launch snapshot and never
   * changes for the session.
   */
  profileId?: string | null;
  /** The pinned profile revision at launch, so a queued choice can revalidate it at the boundary. */
  profileRevision?: string | null;
  /** The agent's own conversation id; `null` when this session has none yet. */
  agentSessionId: string | null;
  /**
   * The agent assigned a conversation id this launch did not know: an ACP `session/new`. The
   * session service persists it once, so a restart resumes the same native conversation.
   */
  onAgentSessionId?(agentSessionId: string): void;
  /** Active `chat_runs.id` stamped onto every item written during this launch. */
  runId?: string | null | undefined;
  /** A new conversation under the id, or the recorded one resumed. */
  how: "start" | "resume";
  /**
   * The recorded conversation must exist. An imported run sets this so a missing native session is
   * a refusal, never a silent fresh conversation.
   */
  strictResume?: boolean | undefined;
  /** A candidate first prompt; only a launch that finds no conversation hands it over. */
  prompt: string | null;
  promptAcceptedAt?: number;
  /** Ids already claimed to this session; the first turn carries them, never a resume. */
  attachments?: readonly string[] | undefined;
  /**
   * A server this launch's own frontends attach to, when the agent keeps the session in one (C1's
   * `opencode serve`). The session service starts it and passes its address; a driver whose agent
   * has no such server gets none and must not start one.
   */
  server?: { url: string; password: string };
  onStatus(status: AgentStatus): void;
  /** The frontend is gone; `reason` is null for a stop the server asked for. */
  onExit(reason: string | null): void;
}

/**
 * The part of a launch request a driver turns into its agent's chat argv. The chat argv is the
 * driver's, not the registry's and not the session service's: only an agent's own frontend knows
 * which flags open it, so adding a driver adds no branch outside that driver.
 */
export type ChatLaunchFacts = Pick<
  ChatLaunchRequest,
  "model" | "provider" | "agentSessionId" | "how" | "strictResume"
>;

/**
 * The persisted writer record of one launch: which process holds this session's agent
 * conversation, so a server that starts again stops it before spawning its own. The service owns
 * it — the path, the pid's identity (`writer-claim.ts`) and the rule that a refused launch keeps
 * the record — and hands the driver this pair; the driver only knows which process it started.
 *
 * - `record(pid)` after the process exists, and again if a driver replaces it (a restarted child).
 * - `release()` when that process is gone; a process that outlived the driver keeps its record, so
 *   the next launch refuses rather than spawning beside it.
 *
 * **A process shared by several sessions is not recorded here.** C1's `opencode serve` holds many
 * sessions' conversations; one per-session record per attached session would let the next launch
 * of session A kill the process session B is using, and the first stop would forget it while it
 * still runs. A shared writer is recorded **once, keyed by the process rather than a session**, at
 * `<dataDir>/chat/opencode-server.json` (`opencode-server.ts`), and released when the last session
 * using it stops. The OpenCode chat driver therefore reports no process through this pair: its
 * conversation is the shared server's, and the pool's process record is the one-writer record.
 * A terminal leg is a client of the same pool record, so the server is the writer, not a
 * per-session pid.
 */
export interface ChatWriterClaim {
  record(pid: number): void;
  release(): void;
}

/**
 * A launch with its argv built and the service's own bookkeeping resolved. The timeline and the
 * writer claim are the service's: the driver gets the timeline it must stream into (its start is
 * the reserved sequence floor) and the record pair it reports its process through. It decides
 * neither.
 */
export interface ChatDriverLaunch {
  sessionId: string;
  /**
   * Which configured `acpAgents.<id>` the executable came from, so a driver's messages name the
   * agent instead of the shared `acp` kind; absent for every built-in driver.
   */
  acpAgentId?: string | undefined;
  /** Reports a model write whose completion cannot be confirmed. */
  onModelWriteUnknown?(): void;
  /**
   * The chat timeline every event of this frontend goes through. The service built it from the
   * reserved sequence floor, so a cursor held from a replaced frontend is a hole and gets a
   * snapshot; a driver must stream into this instance, never its own.
   */
  timeline: ChatTimeline;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /**
   * The native model a profile or the user chose — the same fact `args(facts)` receives, for a
   * driver whose frontend is constructed (Claude's SDK `Options.model`) instead of spawned.
   */
  model: string | null;
  /**
   * The exact catalog model a new chat chose before its first prompt, when the agent takes it on
   * the conversation rather than a launch flag (OpenCode's `POST /api/session`). A ref without a
   * provider cannot be carried by such an agent and is refused before a switch.
   */
  expectedModel?: ChatModelRef | undefined;
  /** The conversation this frontend opens, new or resumed (`Options.sessionId`/`resume`). */
  how: "start" | "resume";
  /** True when the recorded native conversation must exist; an imported run sets it. */
  strictResume?: boolean | undefined;
  /**
   * True when the session's root scope in SQLite already has persisted items. On ordinary resume
   * the driver skips importing native history (and skips re-sending the initial task prompt) so
   * existing persisted rows are never duplicated or overwritten.
   */
  hasPersistedHistory?: boolean | undefined;
  prompt: string | null;
  /** Reports the candidate initial prompt, or its absence, after native history was checked. */
  sendInitialPrompt?(text: string | null): void;
  /**
   * The native session confirmed it applied this exact selection. A driver whose switch happens
   * inside `send`, after the service's preparation, reports it here; catalog validation is not
   * this signal.
   */
  onSelectionApplied?(selection: ChatModelSelection): void;
  /** A resumed frontend observed activity ending and may be able to confirm recovery idle. */
  onRecoveryOpportunity?(): void;
  /**
   * The agent's own conversation id this frontend opens, after the driver's argv was built from it
   * (`ChatLaunchFacts`). A client of an agent server addresses the same id a terminal does.
   */
  agentSessionId: string | null;
  /** The agent assigned a conversation id this launch did not know; see `ChatLaunchRequest`. */
  onAgentSessionId?(agentSessionId: string): void;
  /** The shared server this frontend is a client of, when its agent has one; see `ChatLaunchRequest`. */
  server?: { url: string; password: string };
  /**
   * The live frontend's child conversations. A provider that reports subagents opens one here and
   * streams its items into the child timeline; a provider without them gets undefined and emits no
   * child scopes.
   */
  subagents?: ChatSubagentHost | undefined;
  /** The record of the process holding this session's conversation; see `ChatWriterClaim`. */
  writer: ChatWriterClaim;
  onStatus(status: AgentStatus): void;
  onExit(reason: string | null): void;
}

/**
 * One validated attachment ready for a driver: the client-facing reference plus the resolved
 * local blob. The path never leaves the server; the protocol carries metadata only.
 */
export interface ChatDispatchAttachment extends ChatAttachmentRef {
  readonly storagePath: string;
}

/** Everything a driver is built with: the resolved launch and the service's deadlines. */
export interface ChatDriverStart extends ChatDriverLaunch, ChatTimeouts {}

/**
 * What one `send` hands back. The id is the contract's answer to the client; the outcome is what
 * lets the server's own queue stay honest about delivery.
 */
export interface ChatSendReceipt {
  /** The item the message became, or the error item a driver refused it with. */
  id: string;
  /**
   * Settles when the driver learns whether the agent took the message: `null` when it did, the
   * refusal or transport error when it certainly did not or could not be confirmed. It never
   * rejects, so a launch prompt whose caller ignores the receipt leaves no unhandled rejection.
   *
   * A driver resolves it from its own protocol's answer, never from `send` returning: `send` only
   * puts the message on the wire. The server keeps a queued message in its durable queue until this
   * settles, so a crash in between leaves it visible and `uncertain` rather than silently lost.
   */
  outcome: Promise<Error | null>;
  /** A driver-correlated native whole-turn boundary, independent of delivery acceptance. */
  boundary?: Promise<"settled" | "aborted">;
}

/**
 * One live chat frontend, whatever the agent behind it. `ChatService` owns the session id, the
 * writer record and the sequence floor around it, and decides every client-visible refusal; a
 * driver owns the child (or its client connection), the conversation and the projection into the
 * timeline.
 *
 * Rules a driver inherits rather than re-implements:
 * - it never starts a second frontend on one session id (the service refuses the launch first);
 * - it streams into the `timeline` it was handed, whose start is the reserved sequence floor; the
 *   service refuses a driver whose `timeline` is not the one it passed, so a driver cannot put a
 *   stale cursor back on top of a rebuilt conversation;
 * - it reports its process through the launch's `writer` pair and never writes the record's path or
 *   identity itself; a process it shares with other sessions is not this pair's business (see
 *   `ChatWriterClaim`: shared writers are recorded once, keyed by the process, and C1 adds that);
 * - it never invents a client-visible code: a refusal is one of the agent-neutral classes in
 *   `chat-errors.ts` (`ChatUnavailableError`, `ChatModelUnsupportedError`,
 *   `ChatReasoningUnsupportedError`, `ChatRequestUnknownError`) and the RPC layer maps it; a
 *   driver's own text never becomes a code, and a driver-specific failure is an `error` item or an
 *   exit reason.
 */
export interface ChatDriver {
  /** The session this frontend serves; the service's map key and the timeline's owner. */
  readonly sessionId: string;
  /** The chat timeline every event goes through: Corral's, one copy, shared by all drivers. */
  readonly timeline: ChatTimeline;
  /** The session state the chat contract reports. */
  readonly state: ChatSessionState;
  /** True once the frontend is gone and will not report again. */
  readonly closed: boolean;
  /**
   * Starts the frontend. A failure is `onExit` with a reason, not a throw: a driver that throws
   * anyway is treated as one that exited (`ChatService` reports the reason and frees the id).
   */
  start(): void;
  /**
   * Resolves once the frontend is attached to the conversation it names — its history rebuilt and
   * its events subscribed — and rejects when it exits first. Model discovery waits on it; `start`
   * returning is not that signal (a driver hydrates asynchronously). A driver that has nothing to
   * attach may omit it.
   */
  whenReady?(): Promise<void>;
  /** Stops it and resolves once it is gone. Called again after a stop, it just awaits. */
  stop(): Promise<void>;
  /**
   * Puts a message on the wire and returns its id plus the promise that reports whether the agent
   * accepted it. Throwing means it certainly was not sent; the receipt carries the later answer.
   * `attachments` are already validated and confined to this session; a driver forwards each in
   * its provider's own format and never invents one. A null `acceptedAt` means a legacy retry
   * with unknown acceptance time; omitting it means a new send.
   */
  send(
    text: string,
    mode: ChatSendMode,
    selection?: ChatModelSelection | null,
    attachments?: readonly ChatDispatchAttachment[],
    acceptedAt?: number | null,
  ): ChatSendReceipt;
  /** Validate a captured per-turn choice without mutating a currently running turn. */
  prepareSelection?(
    selection: ChatModelSelection,
    options: { forDispatch: boolean },
  ): Promise<void>;
  refreshModels?(): Promise<void>;
  /**
   * The native conversation projected as ordered prompt turns, for `chat.reload`'s append-only
   * reconciliation. `null` when the driver cannot read it, or read it completely; the reload then
   * reports `reloaded-no-history` and nothing is compared. The driver persists nothing itself.
   */
  readHistory?(): Promise<ChatNativeHistory | null>;
  /** On a resumed exclusive frontend, confirm native idle without inferring prior delivery. */
  recoverIdle?(): Promise<boolean>;
  abort(): Promise<void>;
  respond(itemId: string, value: ChatAnswer): void;
  setModel(model: ChatModelRef): Promise<void>;
  setReasoning(level: string): Promise<void>;
}

/** One driver this build ships: what it declares, its chat argv, and how it builds a frontend. */
export interface ChatDriverRegistration {
  readonly capabilities: ChatDriverDeclaration;
  /** The exclusive frontend emits ordered, non-replayed whole-turn start and settlement events. */
  readonly orderedTurnBoundaries?: boolean;
  /** The driver reports completion of history hydration through `sendInitialPrompt`. */
  readonly requiresPreparationSignal?: boolean;
  /** The argument list of a chat launch, from the agent's own CLI. */
  args(facts: ChatLaunchFacts): string[];
  create(launch: ChatDriverStart): ChatDriver;
}

/** The drivers of one build or one `ChatService`, by agent kind. A kind without an entry has none. */
export type ChatDriverRegistry = Partial<Record<AgentKind, ChatDriverRegistration>>;
