import type {
  AgentCommandItem,
  AgentSkillItem,
  ChatAnswer,
  ChatModel,
  ChatModelRef,
  ChatModelSelection,
  ChatVariantChoice,
} from "@corral/protocol/chat";
import { CHAT_MODEL_UNCONFIRMED } from "@corral/protocol/chat";
import { projectComposerContextForProvider } from "@corral/protocol/composer-context";
import type { ChatSendMode, AgentStatus } from "@corral/protocol/rpc";
import { readFileSync } from "node:fs";
import { OpenCodeVariantNames } from "../models/opencode-variants.ts";
import { openCodeProviderNames, withProviderName } from "../models/opencode-providers.ts";
import {
  ChatModelUnsupportedError,
  ChatNativeSessionNotFoundError,
  ChatReasoningUnsupportedError,
  ChatRefusalError,
  ChatRequestUnknownError,
  ChatUnavailableError,
  ChatVariantUnconfirmedError,
  messageOf,
} from "./chat-errors.ts";
import type {
  ChatDispatchAttachment,
  ChatDriver,
  ChatDriverLaunch,
  ChatDriverRegistration,
  ChatLaunchFacts,
  ChatSendReceipt,
  ChatTimeouts,
} from "./chat-driver.ts";
import { toAttachmentRef } from "./chat-attachments.ts";
import {
  OpenCodeProjection,
  newOpenCodeMessageId,
  type OpenCodeAction,
} from "./opencode-projection.ts";
import { OpenCodeSubagentTracker } from "./opencode-subagents.ts";
import { openCodeAuthHeaders } from "./opencode-server.ts";
import {
  openCodeCatalogSignature,
  parseOpenCodeCommands,
  parseOpenCodeSkills,
} from "./opencode-commands.ts";
import {
  collectSkillMentions,
  handoffEndOffset,
  parseLeadingSlashCommand,
} from "./skill-mentions.ts";
import { readNativeHistory, type ChatNativeHistory } from "./chat-reconcile.ts";
import { ServerSentEvents } from "./server-sent-events.ts";
import type { ChatTimeline } from "./timeline.ts";

/** What OpenCode's chat frontend is started with: the launch, its server and the deadlines. */
export interface OpenCodeDriverRequest extends ChatDriverLaunch, ChatTimeouts {}

/** One file attached to a prompt in OpenCode's native `files` shape (a data URL plus its name). */
interface OpenCodePromptFile {
  readonly uri: string;
  readonly name: string;
}

/**
 * Reads each blob at dispatch time and encodes it as a data URL. The native prompt takes the bytes
 * rather than a Corral path, so a file the model needs never depends on its working directory.
 */
function openCodePromptFiles(attachments: readonly ChatDispatchAttachment[]): OpenCodePromptFile[] {
  return attachments.map((attachment) => ({
    uri: `data:${attachment.mimeType};base64,${readFileSync(attachment.storagePath).toString("base64")}`,
    name: attachment.filename ?? attachment.id,
  }));
}

/** Child events whose outcome changes the session's aggregate status. */
const CHILD_STATUS_EVENTS = new Set([
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.interrupted",
  "session.execution.failed",
  "session.step.started",
  "session.step.failed",
  "session.idle",
  "session.deleted",
]);

/** How many hydrate/reconnect attempts a dead server gets before the frontend is reported gone. */
const RECONNECT_ATTEMPTS = 3;
const RECONNECT_DELAY_MS = 250;
const REQUEST_TIMEOUT_MS = 10_000;
/** The page size asked of `GET /api/session/:id/message`; the server may return fewer. */
const HISTORY_PAGE_LIMIT = 200;
/**
 * How long one unconfirmed model or variant is polled for a live `GET /api/model` pair. A
 * successful list may still be incomplete while plugins settle; the bound keeps a send from
 * hanging forever, and its absence after it is still not evidence of removal.
 *
 * Measured on OpenCode v2.4.5 (isolated config/data): successive 200 responses on one server
 * generation listed 0, then 581, then 384 enabled models; a selected pair present in the second was
 * absent from the third. That is why neither a short list nor a later omission is a removal.
 */
const LIVE_REFRESH_TIMEOUT_MS = 1_500;
const LIVE_REFRESH_EMPTY_TIMEOUT_MS = 4_000;
const LIVE_REFRESH_DELAY_MS = 150;
const MODELS_SETTLE_DELAY_MS = 250;
const MODELS_SETTLE_MAX_MS = 12_000;
/**
 * Background settle window for commands/skills after hydrate. OpenCode's initial `/api/command`
 * and `/api/skill` calls can return empty or built-ins only while plugins activate, and `/api/event`
 * does not emit `command.updated` / `skill.updated` for that startup activation.
 */
const COMMANDS_SETTLE_DELAY_MS = 250;
const COMMANDS_SETTLE_QUIET_MS = 2_000;
const COMMANDS_SETTLE_MAX_MS = 12_000;
/**
 * The most pages one hydration walks. A cursor that repeats or a server that keeps inventing a
 * `cursor.next` must end the walk instead of holding the frontend on the hydrate path, so the
 * transcript is what was read so far and the timeline says it starts partway.
 */
const HISTORY_MAX_PAGES = 100;
/** The most messages one hydration keeps, for a server that returns enormous pages. */
const HISTORY_MAX_MESSAGES = 20_000;

/**
 * One OpenCode chat session: an HTTP/SSE client of the `opencode serve` Corral started for this
 * run (`opencode-server.ts`), which owns the conversation. The driver never starts a process of
 * its own; the server is shared by every OpenCode session of this run.
 *
 * - The session id is Corral's (`Session.agentSessionId`, shaped `ses_…`); `POST /api/session`
 *   accepts it, so settle/continue/restart keep one id. A server that restarted without the
 *   session re-creates it under that id.
 * - Streaming is `GET /api/event`, filtered to this session by `data.sessionID`. Events carry a
 *   `durable` sequence, but the timeline's sequence is Corral's own: ordering comes from the
 *   projection, and every reconnect rebuilds the transcript from
 *   `GET /api/session/:id/message`, which is the path that works after a server restart. Only a
 *   text delta that arrives while the transcript is rebuilt is measured against the rebuilt text;
 *   a live delta is always appended whole.
 * - A permission request becomes a `select` user request (allow once, allow always, reject) sent to
 *   `POST …/permission/:requestID/reply`; an answer from the terminal's own prompt arrives as
 *   `permission.replied` and resolves the same item, so one request has one resolution.
 * - `chat.send` maps `steer` to OpenCode's `delivery: "steer"` (measured from 2.2.5's own client
 *   schema); there is no delivery for a prompt. A follow-up is Corral's own queue and is started
 *   by the service as a later prompt, not handed to OpenCode's queue, so the model it runs on is
 *   the one captured when it was queued. A prompt while a turn runs is refused instead of
 *   silently steering, because the client offers steer/follow-up by turn state (B3).
 * - The model is per session in OpenCode (`POST /api/session/:id/model`, `Model.Ref` of `id`,
 *   `providerID` and an optional `variant`; the reply is `204`), and `POST /api/session` takes the
 *   same ref for the first turn. Corral's selection is applied by the service immediately before a
 *   prompt, on the turn boundary, never to a running turn: OpenCode re-reads the session's model
 *   when a step starts, so a switch under a running turn could reach a later step of the same turn.
 *   `steer` never switches. A switch replaces the whole ref, so an untouched variant the terminal
 *   chose would be lost by one sent for an equal model: the driver reads `GET /api/session/:id`
 *   first and switches only when the model or the explicitly chosen variant differs. A model-only
 *   choice sends no variant (OpenCode's Default); an explicit variant is sent by name. A read that
 *   cannot name the session's model refuses the prompt instead, so the terminal's variant is never
 *   dropped unseen.
 * - `Model.Info.variants` are request overlays (headers and body settings), not thinking levels:
 *   only their names are exposed, as `ChatModel.variants`, and the native `Default` is the absence
 *   of an overlay. A named variant may change more than reasoning, so its contents never reach a
 *   client and the picker forwards only a name or an explicit `Default`.
 *
 * Models: the driver offers the enabled entries of `GET /api/model` (the endpoint already lists
 * chat models) and refuses a model it cannot find there instead of switching to it.
 */
export class OpenCodeDriver implements ChatDriver {
  readonly timeline: ChatTimeline;
  readonly #request: OpenCodeDriverRequest;
  readonly #projection: OpenCodeProjection;
  readonly #subagents: OpenCodeSubagentTracker | undefined;
  readonly #requestTimers = new Map<string, NodeJS.Timeout>();
  readonly #ready = Promise.withResolvers<void>();
  #closed = false;
  #stopping = false;
  #readyTimer: NodeJS.Timeout | undefined;
  /** The live SSE body; cancelling it is how a stop ends the stream without aborting the fetch. */
  #body: ReadableStream<Uint8Array> | undefined;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #connecting = false;
  #promptSent = false;
  #hydrated = false;
  #failureReason: string | undefined;
  #failureError: Error | undefined;
  /** The selection the service prepared for the next prompt; see `prepareSelection`. */
  #prepared: ChatModelSelection | null = null;
  #commands: AgentCommandItem[] = [];
  #skills: AgentSkillItem[] = [];
  #commandsLoaded = false;
  #skillsLoaded = false;
  #commandsSettleAbort: AbortController | undefined;
  #modelsSettleAbort: AbortController | undefined;
  #lastDurableSequence = -1;
  readonly #turnBoundaries = new Map<
    string,
    { delivered: number | null; resolve: (outcome: "settled" | "aborted") => void }
  >();

  constructor(request: OpenCodeDriverRequest) {
    this.#request = request;
    // Ordinary chat consumers observe failure through onExit; readiness is for model discovery.
    void this.#ready.promise.catch(() => undefined);
    this.timeline = request.timeline;
    this.#projection = new OpenCodeProjection(this.timeline, {
      now: () => Date.now(),
      dialogTimeoutMs: request.dialogTimeoutMs,
    });
    this.#subagents =
      request.subagents === undefined || request.agentSessionId === null
        ? undefined
        : new OpenCodeSubagentTracker(request.subagents, request.agentSessionId, this.timeline, {
            now: () => Date.now(),
            dialogTimeoutMs: request.dialogTimeoutMs,
            children: async (parentId) =>
              arrayField(
                await this.#json("GET", `/api/session?parentID=${encodeURIComponent(parentId)}`),
                "data",
              ) ?? [],
            session: async (id) => {
              const body = await this.#json("GET", `/api/session/${encodeURIComponent(id)}`);
              return recordField(body, "data") ?? body;
            },
            history: (id) => this.#history(id),
            permissions: async (id) =>
              arrayField(
                await this.#json("GET", `/api/session/${encodeURIComponent(id)}/permission`),
                "data",
              ) ?? [],
            reply: async (childId, requestId, decision) => {
              await this.#json(
                "POST",
                `/api/session/${encodeURIComponent(childId)}/permission/${encodeURIComponent(requestId)}/reply`,
                { decision },
              );
            },
          });
  }

  /** Resolves once the server answered the session and its transcript; rejects when it exits. */
  whenReady(): Promise<void> {
    return this.#ready.promise;
  }

  /**
   * The native transcript as prompt turns; a truncated or failed read is `null`, because a partial
   * history cannot prove where the saved prefix ends.
   */
  async readHistory(): Promise<ChatNativeHistory | null> {
    const id = this.#request.agentSessionId;
    if (this.#closed || id === null) return null;
    await this.#ready.promise.catch(() => undefined);
    if (this.#closed) return null;
    try {
      const history = await this.#history(id);
      if (history.truncated) return null;
      return readNativeHistory(
        (timeline) => {
          new OpenCodeProjection(timeline, {
            now: () => Date.now(),
            dialogTimeoutMs: this.#request.dialogTimeoutMs,
            publishHistoryModel: false,
          }).loadHistory(history.messages);
        },
        (item) => item.id,
      );
    } catch {
      return null;
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  get sessionId(): string {
    return this.#request.sessionId;
  }

  get state() {
    return this.timeline.state;
  }

  /** Starts talking to the server. Never throws: a failure is `onExit` with its reason. */
  start(): void {
    if (this.#request.server === undefined) {
      this.#finish("the opencode chat needs the server Corral starts; none was passed");
      return;
    }
    this.#readyTimer = setTimeout(
      () => this.#finish(`opencode did not answer within ${seconds(this.#request.readyTimeoutMs)}`),
      Math.max(1, this.#request.readyTimeoutMs),
    );
    void this.#run();
  }

  /** Stops the frontend: the stream and the request deadlines end, the conversation stays. */
  async stop(): Promise<void> {
    if (this.#closed) return;
    this.#stopping = true;
    this.#clearTimers();
    this.#subagents?.close();
    for (const itemId of this.#projection.expireAll()) this.#clearRequestTimer(itemId);
    this.#finish(null);
  }

  send(
    text: string,
    mode: ChatSendMode,
    selection?: ChatModelSelection | null,
    attachments?: readonly ChatDispatchAttachment[],
    acceptedAt: number | null = Date.now(),
  ): ChatSendReceipt {
    if (mode === "prompt" && this.timeline.state.turn === "working") {
      // The client offers steer and follow-up while a turn runs; a prompt would be a second
      // writer on the same turn, so it is refused visibly and nothing is sent — and no user item
      // is left behind for a message that never left the driver.
      const refused = `error:send:${newOpenCodeMessageId()}`;
      this.timeline.put({
        kind: "error",
        id: refused,
        text: "a turn is running in this session; steer it or queue a follow-up instead",
      });
      return { id: refused, outcome: Promise.resolve(new ChatRefusalError("a turn is running")) };
    }
    const ids = this.#projection.userMessageIds();
    // A steer keeps the turn's model; only a prompt's own selection may switch, before its text
    // is put on the timeline, so a refused switch leaves nothing claiming the message was sent.
    const chosen = mode === "prompt" ? (selection ?? null) : null;
    const boundary = mode === "prompt" ? Promise.withResolvers<"settled" | "aborted">() : null;
    const delivery = mode === "steer" ? "steer" : "queue";
    const outcome = (async (): Promise<Error | null> => {
      if (chosen !== null) {
        try {
          await this.#applyTurnSelection(chosen);
        } catch (error) {
          const refusal = messageOf(error);
          this.timeline.put({
            kind: "error",
            id: `error:send:${ids.messageId}`,
            text: `opencode did not switch the model, so the message was not sent: ${refusal}`,
          });
          // The prompt was not attempted, so the words certainly did not enter the conversation;
          // the server keeps them queued as undelivered instead of uncertain.
          return new ChatRefusalError(refusal);
        }
      }
      let files: OpenCodePromptFile[] | undefined;
      if (attachments !== undefined && attachments.length > 0) {
        try {
          files = openCodePromptFiles(attachments);
        } catch (error) {
          this.timeline.put({
            kind: "error",
            id: `error:send:${ids.messageId}`,
            text: `opencode could not read an attachment, so the message was not sent: ${messageOf(error)}`,
          });
          return new ChatRefusalError(messageOf(error));
        }
      }
      this.#projection.userMessage(
        text,
        ids.messageId,
        attachments?.map((attachment) => toAttachmentRef(attachment)),
        {
          acceptedAt: acceptedAt ?? undefined,
          ...(mode === "steer" ? { steer: true as const } : {}),
        },
      );
      if (boundary !== null)
        this.#turnBoundaries.set(ids.messageId, {
          delivered: null,
          resolve: boundary.resolve,
        });
      try {
        const mentionsFrom = handoffEndOffset(text);
        const mentionedSkills = await this.#resolveMentionedSkills(text, mentionsFrom);
        const command = mentionsFrom === 0 ? await this.#resolveLeadingCommand(text) : undefined;
        if (command !== undefined) {
          const wireArgs = projectComposerContextForProvider(command.args, attachments);
          await this.#command(command.name, wireArgs, delivery, files, mentionedSkills);
        } else {
          const wireText = projectComposerContextForProvider(text, attachments);
          await this.#prompt(ids.messageId, wireText, delivery, files, mentionedSkills);
        }
        return null;
      } catch (error) {
        // A 4xx answer is the server rejecting the request; a lost connection or 5xx may have
        // reached the session, so it is not reported as certainly unsent.
        const refused =
          error instanceof OpenCodeHttpError && error.status < 500 && error.status !== 408;
        if (refused) this.#turnBoundaries.delete(ids.messageId);
        this.timeline.put({
          kind: "error",
          id: `error:send:${ids.messageId}`,
          text: `${refused ? "opencode did not accept the message" : "Could not confirm whether opencode accepted the message"}: ${messageOf(error)}`,
        });
        return refused
          ? new ChatRefusalError(messageOf(error))
          : error instanceof Error
            ? error
            : new Error(messageOf(error));
      }
    })();
    return {
      id: ids.itemId,
      outcome,
      ...(boundary === null ? {} : { boundary: boundary.promise }),
    };
  }

  /** Interrupts the running execution; a request waiting for an answer can no longer be resolved. */
  async abort(): Promise<void> {
    for (const itemId of this.#projection.expireAll()) this.#clearRequestTimer(itemId);
    try {
      await this.#json("POST", `/api/session/${encodeURIComponent(this.#session())}/interrupt`);
    } catch (error) {
      if (this.#closed) return;
      this.#projection.applyEvent({
        type: "session.execution.failed",
        data: { sessionID: this.#session(), error: { message: messageOf(error) } },
      });
    }
  }

  /** Answers a permission request; throws when the item is not waiting for one. */
  respond(itemId: string, value: ChatAnswer): void {
    if (this.#subagents?.respond(itemId, value) === true) {
      this.#report({ state: "working" });
      return;
    }
    const answer = this.#projection.answer(itemId, value);
    if (answer === undefined) throw new ChatRequestUnknownError(itemId);
    this.#clearRequestTimer(itemId);
    void this.#json(
      "POST",
      `/api/session/${encodeURIComponent(this.#session())}/permission/${encodeURIComponent(answer.requestId)}/reply`,
      { decision: answer.decision },
    ).catch((error: unknown) => {
      this.timeline.put({
        kind: "error",
        id: `error:permission:${answer.requestId}`,
        text: `opencode did not accept the answer: ${messageOf(error)}`,
      });
    });
    this.#report({ state: "working" });
  }

  /**
   * A direct switch is refused: the service owns the boundary and applies the choice through
   * `prepareSelection`, immediately before a prompt. Switching here would change the model under a
   * running turn.
   */
  async setModel(model: ChatModelRef): Promise<void> {
    throw new ChatModelUnsupportedError(
      model,
      "opencode model choices are applied on the next turn",
    );
  }

  /**
   * Validates a choice without touching the session, and holds it for the next prompt when the
   * service says this is the dispatch. A snapshot can confirm an offer, but not its absence:
   * OpenCode does not report when asynchronous plugin discovery has settled.
   */
  async prepareSelection(
    selection: ChatModelSelection,
    options: { forDispatch: boolean },
  ): Promise<void> {
    if (options.forDispatch) this.#prepared = null;
    if (selection.level !== null)
      throw new ChatReasoningUnsupportedError(
        selection.level,
        "opencode models have no thinking levels in this build",
      );
    const model = await this.#offeredModel(selection.model, selection.variant);
    if (selection.variant?.kind === "named") {
      if (!model.variants?.includes(selection.variant.name))
        throw new ChatVariantUnconfirmedError(selection.variant.name);
    }
    if (options.forDispatch) this.#prepared = selection;
  }

  async setReasoning(level: string): Promise<void> {
    throw new ChatReasoningUnsupportedError(
      level,
      "the opencode driver has no reasoning levels in this build",
    );
  }

  /**
   * Applies a prompt's own model before its text: the service prepared it at the boundary, and a
   * prepared choice that names another model proves the two calls are out of step, so the turn is
   * refused instead of running on either. The session's current model is read first: a switch for
   * an equal `id` and `providerID` would replace the ref the terminal chose and drop its `variant`,
   * so only a real difference is switched, and the switch names no variant (Corral's selection has
   * none; the model's default is the honest choice). A read that fails or names no model refuses the
   * turn, because switching blind could silently discard the terminal's variant and not switching
   * could run on the terminal's model.
   */
  async #applyTurnSelection(selection: ChatModelSelection): Promise<void> {
    const prepared = this.#prepared;
    this.#prepared = null;
    // The service never sends a level for a driver without levels; a level that arrives anyway is
    // a choice this session cannot run, and substituting the default would be a silent change.
    if (selection.level !== null)
      throw new ChatReasoningUnsupportedError(
        selection.level,
        "opencode models have no thinking levels in this build",
      );
    if (
      prepared !== null &&
      (!sameModelRef(prepared.model, selection.model) ||
        variantKeyOf(prepared.variant) !== variantKeyOf(selection.variant))
    )
      throw new ChatRefusalError("opencode has not confirmed this turn's selection");
    const current = await this.#sessionModel();
    const model = await this.#offeredModel(selection.model, selection.variant);
    if (selection.variant?.kind === "named") {
      if (!model.variants?.includes(selection.variant.name))
        throw new ChatVariantUnconfirmedError(selection.variant.name);
    }
    const switchNeeded =
      !sameModelRef(current, selection.model) ||
      (selection.variant !== undefined &&
        variantKeyOf(selection.variant) !== variantKeyOf(current.variant));
    if (switchNeeded) await this.#switchModel(selection.model, selection.variant);
    if (!this.#closed) {
      const variant = variantAfterSelection(current, selection);
      this.timeline.setState({
        model,
        variant,
      });
      this.#request.onSelectionApplied?.(selection);
    }
  }

  /**
   * The model `GET /api/session/:id` reports right now, including any `variant` the terminal chose.
   * The ref is narrowed to what Corral compares; a variant is deliberately not carried, because the
   * decision is whether a switch is needed at all.
   */
  async #sessionModel(): Promise<SessionModel> {
    let body: unknown;
    try {
      body = await this.#json("GET", `/api/session/${encodeURIComponent(this.#session())}`);
    } catch (error) {
      throw new ChatUnavailableError(
        `opencode could not confirm the session's model: ${messageOf(error)}`,
        "turn-unconfirmed",
      );
    }
    const model = sessionModelOf(body);
    if (model === undefined)
      throw new ChatUnavailableError(
        "opencode did not report the session's model",
        "turn-unconfirmed",
      );
    return model;
  }

  /**
   * A snapshot confirms a model's presence, never that a missing plugin model was removed. A
   * successful but incomplete list is therefore re-read for a bounded time before a choice is
   * refused as unconfirmed.
   */
  async #offeredModel(
    model: ChatModelRef,
    variant: ChatVariantChoice | undefined,
  ): Promise<ChatModel> {
    if (model.provider === null)
      throw new ChatModelUnsupportedError(model, "opencode models need a provider");
    const timeoutMs =
      this.timeline.state.models.length === 0
        ? LIVE_REFRESH_EMPTY_TIMEOUT_MS
        : LIVE_REFRESH_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    let models: ChatModel[];
    try {
      models = (await this.#catalog(deadline)).models;
    } catch (error) {
      if (variant?.kind === "named") throw new ChatVariantUnconfirmedError(variant.name);
      throw new ChatUnavailableError(
        `opencode could not confirm its model list: ${messageOf(error)}`,
        "turn-unconfirmed",
      );
    }
    this.#publishModels(models, "ready");
    let offered = models.find((entry) => sameModelRef(entry, model));
    if (
      offered === undefined ||
      (variant?.kind === "named" && !offered.variants?.includes(variant.name))
    ) {
      offered = await this.#refreshForChoice(model, variant, deadline);
    }
    if (offered === undefined && variant?.kind === "named")
      throw new ChatVariantUnconfirmedError(variant.name);
    if (offered === undefined)
      throw new ChatUnavailableError(CHAT_MODEL_UNCONFIRMED, "turn-unconfirmed");
    return offered;
  }

  /** Refresh the live catalog in place, keeping partial data and treating failure as unknown. */
  async refreshModels(): Promise<void> {
    if (this.#closed) throw new ChatUnavailableError("the chat frontend was stopped", "exited");
    this.timeline.setState({ modelsStatus: "loading" });
    try {
      const { models } = await this.#catalog();
      this.#publishModels(models, "ready");
    } catch (error) {
      // Keep the previous rows: a failed refresh is not proof that a model was removed.
      this.timeline.setState({ modelsStatus: "error" });
      throw new ChatUnavailableError(
        `opencode could not refresh its model list: ${messageOf(error)}`,
        "turn-unconfirmed",
      );
    }
  }

  async #refreshForChoice(
    model: ChatModelRef,
    variant: ChatVariantChoice | undefined,
    deadline: number,
  ): Promise<ChatModel | undefined> {
    if (this.#closed) return undefined;
    this.timeline.setState({ modelsStatus: "loading" });
    let sawSuccess = false;
    let latest: ChatModel[] | undefined;
    while (!this.#closed && Date.now() < deadline) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- polling a settling plugin list is the point
        const { models } = await this.#catalog(deadline);
        sawSuccess = true;
        latest = models;
        this.#publishModels(models, "ready");
        const offered = models.find((entry) => sameModelRef(entry, model));
        if (
          offered !== undefined &&
          (variant?.kind !== "named" || offered.variants?.includes(variant.name))
        )
          return offered;
      } catch {
        // A failed probe says nothing about the pair; keep polling until the bound.
      }
      // oxlint-disable-next-line no-await-in-loop -- see above
      await delay(LIVE_REFRESH_DELAY_MS);
    }
    if (!this.#closed) this.timeline.setState({ modelsStatus: sawSuccess ? "ready" : "error" });
    return latest?.find((entry) => sameModelRef(entry, model));
  }

  /** Merge a live list into the shown rows so a smaller partial response never erases useful data. */
  #publishModels(models: ChatModel[], status: "ready" | "error"): void {
    const incoming = new Map(models.map((model) => [modelIdentity(model), model]));
    const merged = new Map<string, ChatModel>(
      this.timeline.state.models.map((entry) => [
        modelIdentity(entry),
        incoming.has(modelIdentity(entry)) ? entry : { ...entry, stale: true },
      ]),
    );
    for (const [key, model] of incoming) {
      const fresh = { ...model };
      delete fresh.stale;
      merged.set(key, fresh);
    }
    this.timeline.setState({
      models: [...merged.values()],
      modelsStatus: status,
    });
  }

  /** `POST …/model` with the ref shape OpenCode documents; `204` is the only success. */
  async #switchModel(model: ChatModelRef, variant: ChatVariantChoice | undefined): Promise<void> {
    if (model.provider === null)
      throw new ChatModelUnsupportedError(model, "opencode models need a provider");
    try {
      await this.#json(
        "POST",
        `/api/session/${encodeURIComponent(this.#session())}/model`,
        {
          model: {
            id: model.id,
            providerID: model.provider,
            ...(variant?.kind === "named" ? { variant: variant.name } : {}),
          },
        },
        204,
      );
    } catch (error) {
      // A 4xx is the server answering and refusing the write, so nothing changed. A lost
      // connection, a 5xx or an unexpected 2xx may have applied it before the answer went missing,
      // and only the native server's own generation can end that doubt.
      if (error instanceof OpenCodeHttpError && error.unexpectedSuccess) {
        this.#request.onModelWriteUnknown?.();
        throw new ChatRefusalError("the model switch outcome is unknown; the message was not sent");
      }
      if (error instanceof OpenCodeHttpError && error.status < 500 && error.status !== 408)
        throw new ChatRefusalError(messageOf(error));
      this.#request.onModelWriteUnknown?.();
      throw new ChatRefusalError("the model switch outcome is unknown; the message was not sent");
    }
  }

  /** The enabled chat models and their context windows, from one `GET /api/model`. */
  async #catalog(
    deadline?: number,
    signal?: AbortSignal,
  ): Promise<{ models: ChatModel[]; windows: Map<string, number> }> {
    const query = this.#locationQuery();
    const [models, providers] = await Promise.all([
      this.#json("GET", `/api/model?${query}`, undefined, undefined, deadline, signal),
      this.#json("GET", `/api/provider?${query}`, undefined, undefined, deadline, signal).catch(
        () => undefined,
      ),
    ]);
    return catalogOf(models, openCodeProviderNames(providers));
  }

  /** Connect, hydrate, and keep the stream alive until the frontend stops or the server dies. */
  async #run(): Promise<void> {
    let attempts = 0;
    while (!this.#stopping && !this.#closed) {
      // oxlint-disable-next-line no-await-in-loop -- one connection attempt per iteration is the point
      const outcome = await this.#connect();
      if (outcome === "connected") {
        attempts = 0;
        if (this.#stopping || this.#closed) return;
        // oxlint-disable-next-line no-await-in-loop -- the stream ended; one delay before reconnecting
        await delay(RECONNECT_DELAY_MS);
        continue;
      }
      attempts += 1;
      if (attempts >= RECONNECT_ATTEMPTS) {
        this.#finish(this.#failureReason ?? "the opencode server stopped answering");
        return;
      }
      this.#failureReason = outcome;
      // oxlint-disable-next-line no-await-in-loop -- one reconnect attempt per iteration is the point
      await delay(RECONNECT_DELAY_MS);
    }
  }

  /**
   * One connection: subscribe to the event stream, rebuild the transcript once the stream is up,
   * then apply what arrived during the rebuild. Returns `connected` when the stream ended after a
   * successful connection, or the reason it could not connect.
   */
  async #connect(): Promise<string> {
    if (this.#connecting) return "already connecting";
    this.#connecting = true;
    const buffered: unknown[] = [];
    let connected = false;
    try {
      if (!this.#hydrated) await this.#ensureSession();
      // No abort signal on the stream: aborting a fetch with an open body destroys an undici
      // response with an error nobody can observe. Cancelling the body stops the read instead, and
      // a server that has not answered yet is bounded by the ready/request deadlines.
      const response = await fetch(this.#url("/api/event"), {
        headers: {
          ...openCodeAuthHeaders(this.#request.server!),
          accept: "text/event-stream",
          "cache-control": "no-cache",
        },
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return `the opencode server answered ${response.status} for its events`;
      }
      const body = response.body;
      if (body === null) return "the opencode server sent no event stream";
      this.#body = body;
      if (this.#closed) {
        await body.cancel().catch(() => undefined);
        return "connected";
      }
      let parser = new ServerSentEvents();
      const decoder = new TextDecoder();
      for await (const chunk of body) {
        const events = parser.push(decoder.decode(chunk, { stream: true }));
        for (const event of events) {
          if (!connected) {
            buffered.push(event);
            if (typeOfEvent(event) === "server.connected") {
              connected = true;
              // oxlint-disable-next-line no-await-in-loop -- hydrate once, before the buffered events
              const failure = await this.#hydrate();
              if (failure !== undefined) return failure;
              // Buffered events arrived while the transcript was being rebuilt; text they carry is
              // measured against the rebuilt text, because that snapshot may already contain it.
              for (const queued of buffered.splice(0)) this.#onEvent(queued, true);
            }
            continue;
          }
          this.#onEvent(event);
        }
        if (this.#stopping || this.#closed) return "connected";
      }
      return connected ? "connected" : "the opencode event stream ended before it connected";
    } catch (error) {
      if (this.#stopping || this.#closed) return "connected";
      if (error instanceof ChatNativeSessionNotFoundError) this.#failureError ??= error;
      return `lost the opencode server: ${messageOf(error)}`;
    } finally {
      this.#connecting = false;
      this.#body = undefined;
    }
  }

  /**
   * Each catalogued model's context window. A server whose catalog cannot be read still has a
   * transcript worth showing, so the reading loses its percentage instead of the session failing.
   * The model list also stays empty, which is why `prepareSelection` re-reads it before a choice.
   */
  async #modelCatalog(): Promise<{ models: ChatModel[]; windows: Map<string, number> }> {
    try {
      const catalog = await this.#catalog();
      this.#publishModels(catalog.models, "ready");
      return catalog;
    } catch {
      this.timeline.setState({ modelsStatus: "error" });
      return { models: [], windows: new Map() };
    }
  }

  /**
   * The whole transcript in chronological order, read newest-first page by page. Pages start at
   * `order=desc` and then follow only `cursor.next`, as the endpoint's contract requires (a cursor
   * may not be combined with `order`). Paging backwards matters when a page cap is reached: the
   * transcript then keeps the newest messages, including the current turn and every answer's model,
   * and says that earlier ones are missing instead of presenting the oldest page as the whole
   * conversation. A server that ignores `limit` answers with everything and a null cursor, which
   * ends the walk after one page.
   */
  async #history(session: string): Promise<{ messages: unknown[]; truncated: boolean }> {
    const messages: unknown[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let truncated = false;
    let complete = false;
    for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
      const query = new URLSearchParams({ limit: String(HISTORY_PAGE_LIMIT) });
      if (cursor === undefined) query.set("order", "desc");
      else query.set("cursor", cursor);
      // oxlint-disable-next-line no-await-in-loop -- each page starts where the previous one ended
      const body = await this.#json(
        "GET",
        `/api/session/${encodeURIComponent(session)}/message?${query.toString()}`,
      );
      let added = 0;
      for (const message of arrayField(body, "data") ?? []) {
        const id = stringField(message, "id");
        if (id !== undefined) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        if (messages.length >= HISTORY_MAX_MESSAGES) {
          truncated = true;
          break;
        }
        messages.push(message);
        added += 1;
      }
      if (truncated) break;
      const next = stringField(recordField(body, "cursor"), "next");
      if (next === undefined) {
        complete = true;
        break;
      }
      // No new message or a cursor already followed means the server is not advancing; walking it
      // again would repeat the same page until the page cap, and the cap is what reports the limit.
      if (added === 0 || cursors.has(next)) {
        truncated = true;
        break;
      }
      cursors.add(next);
      cursor = next;
    }
    if (!complete && !truncated) truncated = true;
    messages.reverse();
    return { messages, truncated };
  }

  /** Rebuilds transcript, session state and pending permissions from the server. */
  async #hydrate(): Promise<string | undefined> {
    const session = this.#session();
    try {
      const info = await this.#json("GET", `/api/session/${encodeURIComponent(session)}`);
      const data = recordField(info, "data") ?? info;
      const running = this.#projection.sessionState({
        model: recordField(data, "model"),
        time: recordField(data, "time"),
      });
      const skipHistory = this.#request.hasPersistedHistory === true;
      const [history, catalog] = await Promise.all([
        skipHistory ? Promise.resolve(undefined) : this.#history(session),
        this.#modelCatalog(),
        this.#refreshCommands(),
        this.#refreshSkills(),
      ]);
      const list = history?.messages ?? [];
      this.#projection.setModelWindows(catalog.windows);
      if (!skipHistory && history !== undefined) {
        this.#projection.loadHistory(list, { running });
        if (history.truncated) {
          this.timeline.put({
            kind: "notice",
            id: "notice:opencode-history",
            text: "Earlier messages were not loaded: opencode did not finish returning the conversation history.",
          });
        }
      }
      const permissions = await this.#json(
        "GET",
        `/api/session/${encodeURIComponent(session)}/permission`,
      );
      for (const request of arrayField(permissions, "data") ?? []) {
        this.#onEvent({ type: "permission.asked", data: request });
      }
      // Existing child sessions predate this attach; their events may not replay, so their
      // transcripts are rebuilt from the server and their descriptors enter SQLite now.
      await this.#subagents?.hydrate();
      if (!this.#hydrated) this.#hydrated = true;
      this.#clearReadyTimer();
      this.#ready.resolve();
      const last = skipHistory || running ? undefined : lastIdleOf(list);
      if (skipHistory && this.timeline.state.turn === "idle") {
        this.timeline.setState({ turn: "settled" });
      }
      if (this.#subagents?.anyRunning() === true) this.#report({ state: "working" });
      else if (last === "failed") this.#report({ state: "error" });
      else if (last === "interrupted") this.#report({ state: "idle" });
      else if (isBusy(this.timeline.state.turn)) this.#report({ state: "working" });
      else this.#report({ state: "done" });
      this.#sendPromptIfNeeded();
      this.#scheduleCommandsSettle();
      if (catalog.models.length === 0) this.#scheduleModelsSettle();
      return undefined;
    } catch (error) {
      return `the opencode session could not be read: ${messageOf(error)}`;
    }
  }

  /**
   * The launch's candidate first prompt, handed over only when the rebuilt transcript has no user
   * message. A restart and a restore both re-run this after `#hydrate`, so the transcript — not a
   * flag on the session row — decides: a conversation that already has the user's words must never
   * receive the task prompt again.
   */
  #sendPromptIfNeeded(): void {
    if (this.#promptSent) return;
    this.#promptSent = true;
    const prompt = this.#request.prompt;
    if (prompt === null || this.#request.hasPersistedHistory === true) {
      this.#request.sendInitialPrompt?.(null);
      return;
    }
    if (this.timeline.snapshot().items.some(({ item }) => item.kind === "user-message")) {
      this.#request.sendInitialPrompt?.(null);
      return;
    }
    if (this.#request.sendInitialPrompt !== undefined) this.#request.sendInitialPrompt(prompt);
    else {
      const expected = this.#request.expectedModel ?? null;
      this.send(prompt, "prompt", expected === null ? null : { model: expected, level: null });
    }
  }

  #locationQuery(): string {
    return `location[directory]=${encodeURIComponent(this.#request.cwd)}`;
  }

  #scheduleModelsSettle(): void {
    this.#modelsSettleAbort?.abort();
    const controller = new AbortController();
    this.#modelsSettleAbort = controller;
    const { signal } = controller;
    const startedAt = Date.now();
    let previous: string | undefined;

    void (async () => {
      try {
        while (!this.#closed && !this.#stopping && !signal.aborted) {
          // oxlint-disable-next-line no-await-in-loop -- bounded background settle poll
          await delay(MODELS_SETTLE_DELAY_MS, signal);
          if (this.#closed || this.#stopping || signal.aborted) return;
          try {
            // oxlint-disable-next-line no-await-in-loop -- wait for each poll before the next
            const catalog = await this.#catalog(undefined, signal);
            if (this.#closed || this.#stopping || signal.aborted) return;
            if (catalog.models.length > 0) {
              this.#projection.setModelWindows(catalog.windows);
              this.#publishModels(catalog.models, "ready");
              const fingerprint = JSON.stringify(catalog.models);
              if (fingerprint === previous) return;
              previous = fingerprint;
            }
          } catch {
            // Transient startup errors must not fail the session.
          }
          if (Date.now() - startedAt >= MODELS_SETTLE_MAX_MS) return;
        }
      } finally {
        if (this.#modelsSettleAbort === controller) this.#modelsSettleAbort = undefined;
      }
    })();
  }

  #scheduleCommandsSettle(): void {
    this.#commandsSettleAbort?.abort();
    const controller = new AbortController();
    this.#commandsSettleAbort = controller;
    const { signal } = controller;
    const startedAt = Date.now();
    let lastChangedAt = startedAt;
    let signature = openCodeCatalogSignature(this.#commands, this.#skills);

    void (async () => {
      try {
        while (!this.#closed && !this.#stopping && !signal.aborted) {
          // oxlint-disable-next-line no-await-in-loop -- bounded background settle poll
          await delay(COMMANDS_SETTLE_DELAY_MS, signal);
          if (this.#closed || this.#stopping || signal.aborted) return;
          // oxlint-disable-next-line no-await-in-loop -- wait for each poll before scheduling the next
          await Promise.all([this.#refreshCommands(signal), this.#refreshSkills(signal)]);
          if (this.#closed || this.#stopping || signal.aborted) return;
          const now = Date.now();
          const nextSignature = openCodeCatalogSignature(this.#commands, this.#skills);
          if (nextSignature !== signature) {
            signature = nextSignature;
            lastChangedAt = now;
          }
          const hasItems = this.#commands.length > 0 || this.#skills.length > 0;
          if (hasItems && now - lastChangedAt >= COMMANDS_SETTLE_QUIET_MS) return;
          if (now - startedAt >= COMMANDS_SETTLE_MAX_MS) return;
        }
      } finally {
        if (this.#commandsSettleAbort === controller) this.#commandsSettleAbort = undefined;
      }
    })();
  }

  async #refreshCommands(signal?: AbortSignal): Promise<AgentCommandItem[]> {
    try {
      const body = await this.#json(
        "GET",
        `/api/command?${this.#locationQuery()}`,
        undefined,
        undefined,
        undefined,
        signal,
      );
      if (signal?.aborted) return this.#commands;
      const previous = this.#commands;
      const next = parseOpenCodeCommands(body);
      const first = !this.#commandsLoaded;
      this.#commands = next;
      this.#commandsLoaded = true;
      if (
        !this.#closed &&
        (first || openCodeCatalogSignature(previous, []) !== openCodeCatalogSignature(next, []))
      ) {
        this.timeline.setState({ commands: this.#commands });
      }
    } catch {
      // Older servers or transient discovery errors must not fail the session or send.
    }
    return this.#commands;
  }

  async #refreshSkills(signal?: AbortSignal): Promise<AgentSkillItem[]> {
    try {
      const body = await this.#json(
        "GET",
        `/api/skill?${this.#locationQuery()}`,
        undefined,
        undefined,
        undefined,
        signal,
      );
      if (signal?.aborted) return this.#skills;
      const previous = this.#skills;
      const next = parseOpenCodeSkills(body);
      const first = !this.#skillsLoaded;
      this.#skills = next;
      this.#skillsLoaded = true;
      if (
        !this.#closed &&
        (first || openCodeCatalogSignature([], previous) !== openCodeCatalogSignature([], next))
      ) {
        this.timeline.setState({ skills: this.#skills });
      }
    } catch {
      // Older servers or transient discovery errors must not fail the session or send.
    }
    return this.#skills;
  }

  async #resolveMentionedSkills(
    text: string,
    mentionsFrom: number,
  ): Promise<readonly { id: string }[] | undefined> {
    const mentions = collectSkillMentions(text, mentionsFrom);
    if (mentions.length === 0) return undefined;
    const uniqueNames = [...new Set(mentions.map((mention) => mention.name))];
    let known = new Set(this.#skills.map((skill) => skill.name));
    if (!this.#skillsLoaded || uniqueNames.some((name) => !known.has(name))) {
      await this.#refreshSkills();
      known = new Set(this.#skills.map((skill) => skill.name));
    }
    const matched = uniqueNames.filter((name) => known.has(name)).map((id) => ({ id }));
    return matched.length === 0 ? undefined : matched;
  }

  async #resolveLeadingCommand(text: string): Promise<{ name: string; args: string } | undefined> {
    const parsed = parseLeadingSlashCommand(text);
    if (parsed === undefined) return undefined;
    if (!this.#commandsLoaded || !this.#commands.some((entry) => entry.name === parsed.name)) {
      await this.#refreshCommands();
    }
    return this.#commands.some((entry) => entry.name === parsed.name) ? parsed : undefined;
  }

  async #prompt(
    messageId: string,
    text: string,
    delivery: string | undefined,
    files?: readonly OpenCodePromptFile[],
    skills?: readonly { id: string }[],
  ): Promise<void> {
    await this.#json("POST", `/api/session/${encodeURIComponent(this.#session())}/prompt`, {
      id: messageId,
      text,
      ...(delivery === undefined ? {} : { delivery }),
      ...(files === undefined ? {} : { files }),
      ...(skills === undefined ? {} : { skills }),
    });
  }

  async #command(
    name: string,
    args: string,
    delivery: string | undefined,
    files?: readonly OpenCodePromptFile[],
    skills?: readonly { id: string }[],
  ): Promise<void> {
    await this.#json(
      "POST",
      `/api/session/${encodeURIComponent(this.#session())}/command`,
      {
        name,
        text: args,
        ...(delivery === undefined ? {} : { delivery }),
        ...(files === undefined ? {} : { files }),
        ...(skills === undefined ? {} : { skills }),
      },
      204,
    );
  }

  /** Creates the session under Corral's id when the server does not know it (a fresh server). */
  async #ensureSession(): Promise<void> {
    const session = this.#session();
    try {
      await this.#json("GET", `/api/session/${encodeURIComponent(session)}`);
    } catch (error) {
      if (!(error instanceof OpenCodeHttpError) || error.status !== 404) throw error;
      if (this.#request.strictResume === true) throw new ChatNativeSessionNotFoundError("opencode");
      // The first turn's model rides on the session creation (`POST /api/session` takes the same
      // `Model.Ref` as a switch), so a new conversation never starts on the server's default and
      // then has to be moved before its first prompt.
      const expected = this.#request.expectedModel;
      await this.#json("POST", "/api/session", {
        id: session,
        location: { directory: this.#request.cwd },
        ...(expected === null || expected === undefined || expected.provider === null
          ? {}
          : { model: { id: expected.id, providerID: expected.provider } }),
      });
    }
  }

  #onEvent(event: unknown, replay = false): void {
    if (this.#closed) return;
    const type = typeOfEvent(event);
    if (type === undefined) return;
    if (type === "command.updated") {
      if (!replay) void this.#refreshCommands();
      return;
    }
    if (type === "skill.updated") {
      if (!replay) void this.#refreshSkills();
      return;
    }
    const data = recordOf(recordField(event, "data"));
    if (data === undefined) return;
    const sessionId = stringField(data, "sessionID");
    if (type === "session.created") {
      if (sessionId !== undefined && sessionId !== this.#session()) {
        void this.#subagents?.observeCreated(sessionId);
      }
      return;
    }
    if (type === "session.deleted") {
      if (
        sessionId !== undefined &&
        sessionId !== this.#session() &&
        this.#subagents?.onEvent(type, data, replay) === true
      )
        this.#reportChildStatus();
      return;
    }
    if (sessionId !== this.#session()) {
      if (sessionId === undefined) return;
      if (this.#subagents?.onEvent(type, data, replay) === true) {
        if (CHILD_STATUS_EVENTS.has(type)) this.#reportChildStatus();
        return;
      }
      // An event arrived before its `session.created`; reading the session tells whether it is a
      // child of this tree.
      void this.#subagents?.observeCreated(sessionId);
      return;
    }
    const durable = recordOf(recordField(event, "durable"));
    const sequence = durable?.["seq"];
    if (
      durable?.["aggregateID"] === this.#session() &&
      typeof sequence === "number" &&
      Number.isSafeInteger(sequence)
    ) {
      if (sequence <= this.#lastDurableSequence) return;
      this.#lastDurableSequence = sequence;
    }
    if (!replay) this.#observeTurnBoundary(type, data, durable);
    for (const action of this.#projection.applyEvent(
      { type, data, ...eventShape(event) },
      { replay },
    ))
      this.#apply(action);
  }

  #observeTurnBoundary(
    type: string,
    data: Record<string, unknown>,
    durable: Record<string, unknown> | undefined,
  ): void {
    const seq = durable?.["seq"];
    if (
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      durable?.["aggregateID"] !== this.#session()
    )
      return;
    if (type === "session.inbox.delivered") {
      const id = stringField(data, "inboxID");
      const pending = id === undefined ? undefined : this.#turnBoundaries.get(id);
      if (pending !== undefined) pending.delivered = seq;
      return;
    }
    if (
      type !== "session.execution.succeeded" &&
      type !== "session.execution.interrupted" &&
      type !== "session.execution.failed"
    )
      return;
    // Shutdown leaves OpenCode's execution claim in place for recovery.
    if (type === "session.execution.interrupted" && data["reason"] === "shutdown") return;
    for (const [id, pending] of this.#turnBoundaries) {
      if (pending.delivered === null || seq <= pending.delivered) continue;
      this.#turnBoundaries.delete(id);
      pending.resolve(type === "session.execution.succeeded" ? "settled" : "aborted");
    }
  }

  /**
   * A child's execution changed the session's aggregate: it keeps the task Working while any child
   * runs, and settles it once the main turn is done and every child has finished.
   */
  #reportChildStatus(): void {
    if (this.#subagents?.anyRunning() === true) {
      this.#report({ state: "working" });
      return;
    }
    if (this.timeline.state.turn === "settled") this.#report({ state: "done" });
  }

  #apply(action: OpenCodeAction): void {
    switch (action.type) {
      case "status":
        // The main turn may settle while a background child keeps working; the task stays Working
        // until the last child finishes.
        this.#report(
          action.state === "done" && this.#subagents?.anyRunning() === true
            ? { state: "working" }
            : action,
        );
        break;
      case "request-opened": {
        this.#requestTimers.set(
          action.itemId,
          setTimeout(
            () => {
              // Corral stops waiting; OpenCode's own deadline (if any) remains the backstop.
              const item = this.timeline.item(action.itemId);
              if (item?.kind === "user-request" && item.status === "pending")
                this.timeline.put({ ...item, status: "expired" });
              this.#clearRequestTimer(action.itemId);
            },
            Math.max(1, this.#projection.dialogTimeoutMs),
          ).unref(),
        );
        this.#report({ state: "blocked", kind: "question" });
        break;
      }
      case "request-closed":
        this.#clearRequestTimer(action.itemId);
        break;
    }
  }

  #report(action: {
    state: AgentStatus["state"];
    message?: string | undefined;
    kind?: "question";
  }): void {
    const status: AgentStatus = {
      state: action.state,
      updatedAt: Date.now(),
      ...(action.kind === undefined ? {} : { kind: action.kind }),
      ...(action.message === undefined ? {} : { message: action.message }),
    };
    this.#request.onStatus(status);
  }

  #finish(reason: string | null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ready.reject(
      this.#failureError ?? new Error(reason ?? "the opencode chat frontend stopped"),
    );
    this.#subagents?.close();
    this.#clearTimers();
    this.#clearReadyTimer();
    void this.#body?.cancel().catch(() => undefined);
    this.#request.onExit(reason);
  }

  #clearTimers(): void {
    for (const timer of this.#requestTimers.values()) clearTimeout(timer);
    this.#requestTimers.clear();
    if (this.#reconnectTimer !== undefined) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#commandsSettleAbort?.abort();
    this.#commandsSettleAbort = undefined;
    this.#modelsSettleAbort?.abort();
    this.#modelsSettleAbort = undefined;
  }

  #clearRequestTimer(itemId: string): void {
    const timer = this.#requestTimers.get(itemId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.#requestTimers.delete(itemId);
  }

  #clearReadyTimer(): void {
    if (this.#readyTimer === undefined) return;
    clearTimeout(this.#readyTimer);
    this.#readyTimer = undefined;
  }

  #session(): string {
    const session = this.#request.agentSessionId;
    if (session === null) throw new Error("the opencode session has no agent session id");
    return session;
  }

  #url(path: string): string {
    return `${this.#request.server!.url}${path}`;
  }

  /** One JSON request to the server; a non-2xx answer is its typed error with the status. */
  async #json(
    method: string,
    path: string,
    body?: unknown,
    expectedStatus?: number,
    deadline?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const timeout =
      deadline === undefined ? REQUEST_TIMEOUT_MS : Math.max(1, deadline - Date.now());
    const timeoutSignal = AbortSignal.timeout(timeout);
    const response = await fetch(this.#url(path), {
      method,
      headers: {
        ...openCodeAuthHeaders(this.#request.server!),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        accept: "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new OpenCodeHttpError(response.status, detailOf(text, response.status));
    }
    if (expectedStatus !== undefined && response.status !== expectedStatus)
      throw new OpenCodeHttpError(
        response.status,
        response.ok
          ? "the opencode server answered with an unexpected success status"
          : "the opencode server gave an unexpected response",
        response.ok,
      );
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (text === "") return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new OpenCodeHttpError(response.status, "the opencode server answered with non-JSON");
    }
  }
}

/** A non-2xx answer from the server; `status` lets a caller tell a missing session from a dead one. */
class OpenCodeHttpError extends Error {
  readonly status: number;
  /** A 2xx where the caller expected a different success status: the write may have succeeded. */
  readonly unexpectedSuccess: boolean;

  constructor(status: number, message: string, unexpectedSuccess = false) {
    super(message);
    this.name = "OpenCodeHttpError";
    this.status = status;
    this.unexpectedSuccess = unexpectedSuccess;
  }
}

function detailOf(text: string, status: number): string {
  try {
    const parsed: unknown = JSON.parse(text);
    const message = recordField(parsed, "message") ?? recordField(parsed, "error");
    if (typeof message === "string" && message !== "") return message;
  } catch {
    // Not JSON: the text itself is the best description there is.
  }
  return text === "" ? `the opencode server answered ${status}` : text;
}

function typeOfEvent(event: unknown): string | undefined {
  return stringField(event, "type");
}

function eventShape(event: unknown): { id?: string; created?: number } {
  const id = stringField(event, "id");
  const created = recordOf(event)?.["created"];
  return {
    ...(typeof id === "string" ? { id } : {}),
    ...(typeof created === "number" ? { created } : {}),
  };
}

function lastIdleOf(messages: readonly unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const record = recordOf(messages[index]);
    if (record?.["type"] !== "idle") continue;
    const outcome = record["outcome"];
    return typeof outcome === "string" ? outcome : undefined;
  }
  return undefined;
}

function isBusy(turn: string): boolean {
  return turn === "working";
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordField(value: unknown, key: string): unknown {
  return recordOf(value)?.[key];
}

/**
 * The enabled models of `GET /api/model` and their context windows. An entry carries both `id`
 * and `modelID` (2.2.5), or only `id` (2.3.2); a message's ref uses `id`, which is the key that
 * has to match. `GET /api/model` lists chat models unless asked otherwise.
 */
function catalogOf(
  body: unknown,
  providerNames: ReadonlyMap<string, string> = new Map(),
): { models: ChatModel[]; windows: Map<string, number> } {
  const models: ChatModel[] = [];
  const windows = new Map<string, number>();
  for (const entry of arrayField(body, "data") ?? []) {
    const provider = stringField(entry, "providerID");
    const id = stringField(entry, "id") ?? stringField(entry, "modelID");
    if (provider === undefined || id === undefined) continue;
    if (recordField(entry, "enabled") === false) continue;
    const name = stringField(entry, "name");
    const variants = variantNames(recordField(entry, "variants"));
    models.push(
      withProviderName(
        {
          provider,
          id,
          name: name === undefined || name === "" ? id : name,
          ...(variants === undefined ? {} : { variants }),
        },
        providerNames,
      ),
    );
    const context = recordField(recordField(entry, "limit"), "context");
    if (typeof context !== "number" || !Number.isInteger(context) || context <= 0) continue;
    windows.set(`${provider}/${id}`, context);
  }
  return { models, windows };
}

function sameModelRef(left: ChatModelRef, right: ChatModelRef): boolean {
  return left.provider === right.provider && left.id === right.id;
}

function modelIdentity(model: ChatModelRef): string {
  return `${model.provider ?? ""}/${model.id}`;
}

/** The native session's model, with the variant it currently has if OpenCode reports one. */
type SessionModel = ChatModelRef & { variant?: string };

/**
 * The model a `GET /api/session/:id` body reports, in the same keys a `Model.Ref` uses. The body is
 * `{data: {model}}` or the session itself; the model keys follow a catalog entry (`id`/`modelID`,
 * `providerID`/`provider`). An omitted variant is the native `Default`, a named one is the
 * terminal's current overlay; both are part of what a chat attach must preserve.
 */
function sessionModelOf(body: unknown): SessionModel | undefined {
  const data = recordField(body, "data") ?? body;
  const model = recordField(data, "model");
  const provider = stringField(model, "providerID") ?? stringField(model, "provider");
  const id = stringField(model, "id") ?? stringField(model, "modelID");
  if (provider === undefined || id === undefined) return undefined;
  const variant = stringField(model, "variant");
  return { provider, id, ...(variant === undefined || variant === "" ? {} : { variant }) };
}

/** A comparable form for a variant, with the native Default as its own value. */
function variantKeyOf(variant: ChatVariantChoice | string | undefined): string {
  if (variant === undefined) return "";
  if (typeof variant === "string") return variant;
  return variant.kind === "named" ? variant.name : "\u0000default";
}

/**
 * The variant the session has after a prompt's selection: an explicit choice is what was sent, a
 * model-only choice starts at Default, and an omitted variant leaves the terminal's current one.
 */
function variantAfterSelection(
  current: SessionModel,
  selection: ChatModelSelection,
): string | null {
  if (selection.variant?.kind === "named") return selection.variant.name;
  if (selection.variant?.kind === "default") return null;
  if (sameModelRef(current, selection.model)) return current.variant ?? null;
  return null;
}

/** Custom variants may change anything in the request, so nothing but the name is exposed. */
function variantNames(value: unknown): string[] | undefined {
  const parsed = OpenCodeVariantNames.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  const field = recordField(value, key);
  return typeof field === "string" ? field : undefined;
}

function arrayField(value: unknown, key: string): unknown[] | undefined {
  const field = recordField(value, key);
  return Array.isArray(field) ? field : undefined;
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.max(1, ms),
    );
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The chat argv a launch of this driver would use: the driver is an HTTP client, so there is none. */
function openCodeChatArgs(_facts: ChatLaunchFacts): string[] {
  return [];
}

/**
 * The TUI attaches to the same server with `--server <url> --session <id>`, so opening the
 * other view starts a client instead of stopping this one.
 */
export const openCodeChatDriver: ChatDriverRegistration = {
  requiresPreparationSignal: true,
  capabilities: {
    steer: true,
    followUp: true,
    approvals: true,
    modelSwitch: true,
    modelRefresh: true,
    reasoningLevels: false,
    variants: true,
    attachments: true,
    slashCommands: true,
    skills: true,
  },
  args: openCodeChatArgs,
  create: (launch) => new OpenCodeDriver(launch),
};
