import type {
  AgentCommandItem,
  ChatAnswer,
  ChatModel,
  ChatModelRef,
  ChatModelSelection,
  ChatSessionState,
} from "@corral/protocol/chat";
import {
  projectComposerContextForProvider,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { AcpClient, AcpRpcError, AcpTimeoutError, AcpUnavailableError } from "./acp-client.ts";
import { AcpProjection, type AcpAction } from "./acp-projection.ts";
import {
  ChatModelUnsupportedError,
  ChatNativeSessionNotFoundError,
  ChatReasoningUnsupportedError,
  ChatRefusalError,
  ChatRequestUnknownError,
  ChatUnavailableError,
  agentStatus,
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
import { isChatImageMime, toAttachmentRef } from "./chat-attachments.ts";
import { handoffEndOffset } from "./skill-mentions.ts";
import type { ChatTimeline } from "./timeline.ts";

/** What one ACP chat frontend is started with: the resolved launch and its deadlines. */
export interface AcpDriverRequest extends ChatDriverLaunch, ChatTimeouts {}

/** Optional provider-specific hooks layered onto the shared ACP transport. */
export interface AcpDriverHooks {
  onReady?(driver: AcpDriver): void;
  onCommands?(commands: readonly AgentCommandItem[], driver: AcpDriver): void;
  transformPromptText?(text: string, mentionsFrom: number, driver: AcpDriver): string;
}

type AcpPromptContent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string }
  | {
      readonly type: "resource_link";
      readonly uri: string;
      readonly name: string;
      readonly mimeType: string;
    };

/**
 * ACP's native prompt content: images inline as base64, other files as a `resource_link` the
 * agent can open from its own workspace. Text may be empty when only files are attached.
 */
function acpPromptContent(
  text: string,
  attachments: readonly ChatDispatchAttachment[] | undefined,
): AcpPromptContent[] {
  const content: AcpPromptContent[] = [];
  if (text.length > 0) content.push({ type: "text", text });
  for (const attachment of attachments ?? []) {
    if (isChatImageMime(attachment.mimeType)) {
      content.push({
        type: "image",
        mimeType: attachment.mimeType.toLowerCase(),
        data: readFileSync(attachment.storagePath).toString("base64"),
      });
      continue;
    }
    content.push({
      type: "resource_link",
      uri: pathToFileURL(attachment.storagePath).href,
      name: attachment.filename ?? attachment.id,
      mimeType: attachment.mimeType,
    });
  }
  return content;
}

/** The ACP protocol version this client speaks; a newer agent answers the version it supports. */
export const ACP_PROTOCOL_VERSION = 1;

interface PromptBoundary {
  boundary: PromiseWithResolvers<"settled" | "aborted">;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === "string" ? value : undefined;
}

/**
 * One structured chat session over ACP: the configured executable, Corral's chat timeline, and
 * the projection between them. The transport is `acp-client.ts`; this file owns the provider-side
 * setup (`initialize`, `session/new`, `session/load`), the model and thought-level config options,
 * permission requests and Corral's `/mcp` server entry. Antigravity and every configured
 * `acpAgents.<id>` entry share it, so a new ACP agent adds no driver.
 *
 * ACP assigns the conversation id: a new session's id is reported through `onAgentSessionId` and
 * persisted by the session service. A resume loads that id; a session with no recorded id (a
 * launch that failed before `session/new`) starts fresh. ACP replays a loaded conversation as
 * ordinary updates, so `hasPersistedHistory` decides whether those updates are written at all:
 * replaying them beside SQLite rows would duplicate the transcript.
 */
export class AcpDriver implements ChatDriver {
  readonly timeline: ChatTimeline;
  readonly #name: string;
  readonly #request: AcpDriverRequest;
  readonly #hooks: AcpDriverHooks | undefined;
  readonly #projection: AcpProjection;
  readonly #client: AcpClient;
  readonly #ready = Promise.withResolvers<void>();
  readonly #commandsReady = Promise.withResolvers<void>();
  readonly #dialogTimers = new Map<string, NodeJS.Timeout>();
  #commandsReceived = false;
  #session: string | null = null;
  #readyTimer: NodeJS.Timeout | undefined;
  #permissionCounter = 0;
  #deleteSessionSupported = false;
  #closeSessionSupported = false;
  #closed = false;
  #stopping = false;
  #failureReason: string | undefined;
  #failureError: Error | undefined;
  #exited: Promise<void> = Promise.resolve();
  #resolveExited: (() => void) | undefined;

  constructor(request: AcpDriverRequest, name: string, hooks?: AcpDriverHooks) {
    this.#request = request;
    this.#name = name;
    this.#hooks = hooks;
    // Ordinary chat consumers observe failure through onExit, not this optional readiness seam.
    void this.#ready.promise.catch(() => undefined);
    this.timeline = request.timeline;
    this.#projection = new AcpProjection(this.timeline, {
      now: () => Date.now(),
      dialogTimeoutMs: request.dialogTimeoutMs,
      onCommands: (commands) => {
        if (!this.#commandsReceived) {
          this.#commandsReceived = true;
          this.#commandsReady.resolve();
        }
        this.#hooks?.onCommands?.(commands, this);
      },
    });
    this.#client = new AcpClient({
      command: request.command,
      args: request.args,
      cwd: request.cwd,
      env: request.env,
      exitGraceMs: request.exitGraceMs,
      onSpawn: (pid) => request.writer.record(pid),
      onNotification: (method, params) => this.#onNotification(method, params),
      onRequest: (method, params) => this.#onRequest(method, params),
      onExit: (reason) => this.#onClientExit(reason),
    });
  }

  /** Metadata readers await preparation without sending a prompt or opening a saved session. */
  whenReady(): Promise<void> {
    return this.#ready.promise;
  }

  /** Latest slash commands advertised via `available_commands_update`. */
  get commands(): readonly AgentCommandItem[] {
    return this.#projection.commands;
  }

  /** Waits briefly for the initial `available_commands_update` during cold metadata probing. */
  async waitForCommands(timeoutMs: number): Promise<readonly AgentCommandItem[]> {
    if (!this.#commandsReceived && !this.#closed) {
      await Promise.race([
        this.#commandsReady.promise,
        new Promise<void>((resolve) => setTimeout(resolve, Math.max(1, timeoutMs)).unref()),
      ]);
    }
    return this.#projection.commands;
  }

  get requestCwd(): string {
    return this.#request.cwd;
  }

  get requestEnv(): Readonly<Record<string, string>> {
    return this.#request.env;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get sessionId(): string {
    return this.#request.sessionId;
  }

  get state(): ChatSessionState {
    return this.timeline.state;
  }

  /** Spawns the ACP child and prepares its conversation. Never throws for the spawn. */
  start(): void {
    this.#exited = new Promise((resolve) => (this.#resolveExited = resolve));
    this.#readyTimer = setTimeout(
      () =>
        this.#fail(`${this.#name} did not answer within ${seconds(this.#request.readyTimeoutMs)}`),
      Math.max(1, this.#request.readyTimeoutMs),
    );
    this.#client.start();
    void this.#prepare();
  }

  async stop(): Promise<void> {
    if (this.#closed) {
      await this.#exited;
      return;
    }
    this.#stopping = true;
    for (const itemId of this.#projection.expireAll()) this.#clearDialogTimer(itemId);
    if (this.#session !== null && this.timeline.state.turn === "working") {
      this.#client.notify("session/cancel", { sessionId: this.#session });
    }
    await this.#client.stop();
    this.#finish(null);
    await this.#exited;
  }

  send(
    text: string,
    mode: "prompt" | "steer",
    _selection?: ChatModelSelection | null,
    attachments?: readonly ChatDispatchAttachment[],
    acceptedAt = Date.now(),
    reviewComments?: readonly ReviewCommentRecord[],
  ): ChatSendReceipt {
    if (this.#closed) throw this.#unavailable();
    if (mode !== "prompt") {
      // ACP has no steering message in this client; the service offers follow-up instead.
      throw new ChatRefusalError(`${this.#name} does not steer a running turn; queue a follow-up`);
    }
    const sessionId = this.#session;
    if (sessionId === null) throw this.#unavailable();
    // Transform only the dispatched payload so Corral's timeline preserves the user's canonical text.
    const skillText =
      this.#hooks?.transformPromptText === undefined
        ? text
        : this.#hooks.transformPromptText(text, handoffEndOffset(text), this);
    const wireText = projectComposerContextForProvider(skillText, attachments, reviewComments);
    // Read attachments before the user item exists, so a missing file is a refused send.
    const prompt = acpPromptContent(wireText, attachments);
    const boundary: PromptBoundary = { boundary: Promise.withResolvers<"settled" | "aborted">() };
    this.#projection.beginTurn();
    const itemId = this.#projection.userMessage(
      text,
      attachments?.map((attachment) => toAttachmentRef(attachment)),
      { acceptedAt },
      reviewComments,
    );
    this.timeline.setState({ turn: "working" });
    const outcome = this.#client.request("session/prompt", { sessionId, prompt }).then(
      (result) => {
        const stopReason = isRecord(result)
          ? (stringField(result, "stopReason") ?? "end_turn")
          : "end_turn";
        this.#runActions(this.#projection.settle(stopReason));
        boundary.boundary.resolve(
          stopReason === "cancelled" || stopReason === "refusal" ? "aborted" : "settled",
        );
        return null;
      },
      (error: unknown) => {
        const reason = messageOf(error);
        if (!this.#closed) {
          this.#projection.fail(
            error instanceof AcpRpcError
              ? `${this.#name} did not accept the message: ${reason}`
              : `Could not confirm whether ${this.#name} accepted the message: ${reason}`,
          );
        }
        boundary.boundary.resolve("aborted");
        // A JSON-RPC error is the agent's own refusal; anything else may have reached it.
        return error instanceof AcpRpcError || error instanceof AcpTimeoutError
          ? new ChatRefusalError(reason)
          : error instanceof Error
            ? error
            : new Error(reason);
      },
    );
    return { id: itemId, outcome, boundary: boundary.boundary.promise };
  }

  async abort(): Promise<void> {
    for (const itemId of this.#projection.expireAll()) this.#clearDialogTimer(itemId);
    if (this.#session !== null && !this.#closed) {
      this.#client.notify("session/cancel", { sessionId: this.#session });
    }
  }

  respond(itemId: string, value: ChatAnswer): void {
    if (!this.#projection.respond(itemId, value)) throw new ChatRequestUnknownError(itemId);
    this.#clearDialogTimer(itemId);
    this.#request.onStatus(agentStatus("working", Date.now()));
  }

  async setModel(model: ChatModelRef): Promise<void> {
    const sessionId = this.#session;
    const configId = this.#projection.modelConfigId();
    if (sessionId === null || configId === undefined)
      throw new ChatModelUnsupportedError(model, `${this.#name} offers no model selector`);
    if (!this.#projection.offeredModels().includes(model.id))
      throw new ChatModelUnsupportedError(model, `${this.#name} does not offer ${model.id}`);
    const result = await this.#client
      .request(
        "session/set_config_option",
        { sessionId, configId, value: model.id },
        this.#request.readyTimeoutMs,
      )
      .catch((error: unknown) => {
        if (error instanceof AcpUnavailableError) throw this.#unavailable();
        throw new ChatModelUnsupportedError(model, messageOf(error));
      });
    if (isRecord(result)) this.#projection.loadModelState(result["configOptions"]);
    if (this.timeline.state.model?.id !== model.id)
      throw new ChatModelUnsupportedError(model, `${this.#name} did not confirm the model`);
  }

  async setReasoning(level: string): Promise<void> {
    const sessionId = this.#session;
    const configId = this.#projection.thoughtConfigId();
    if (sessionId === null || configId === undefined)
      throw new ChatReasoningUnsupportedError(level, `${this.#name} offers no thinking level`);
    if (!this.#projection.offeredLevels().includes(level))
      throw new ChatReasoningUnsupportedError(level, `${this.#name} does not offer ${level}`);
    const result = await this.#client
      .request(
        "session/set_config_option",
        { sessionId, configId, value: level },
        this.#request.readyTimeoutMs,
      )
      .catch((error: unknown) => {
        if (error instanceof AcpUnavailableError) throw this.#unavailable();
        throw new ChatReasoningUnsupportedError(level, messageOf(error));
      });
    if (isRecord(result)) this.#projection.loadModelState(result["configOptions"]);
    if (this.timeline.state.reasoning !== level)
      throw new ChatReasoningUnsupportedError(level, `${this.#name} did not confirm the level`);
  }

  /**
   * Reads the offered models and each model's dependent thought levels from a metadata session.
   * ACP reports thought levels for one selected model at a time, so the list is re-read per model;
   * a level the agent refuses is not offered for that model, which is how a per-model restriction
   * (for example Carbon rejecting `xhigh`) stays visible without a static table.
   */
  async modelCatalog(
    deadline = Date.now() + this.#request.readyTimeoutMs,
  ): Promise<{ models: ChatModel[]; partial: boolean }> {
    const sessionId = this.#session;
    const configId = this.#projection.modelConfigId();
    if (sessionId === null || configId === undefined)
      return { models: [...this.state.models], partial: false };
    const thoughtId = this.#projection.thoughtConfigId();
    const names = new Map(this.state.models.map((model) => [model.id, model.name]));
    const values = this.#projection.offeredModels();
    const originalModel = this.state.model?.id;
    const originalLevel = this.state.reasoning;
    const models: ChatModel[] = [];
    let partial = false;
    for (const value of values) {
      if (Date.now() >= deadline) {
        partial = true;
        break;
      }
      const model: ChatModel = { provider: null, id: value, name: names.get(value) ?? value };
      const selected = await this.#client
        .request(
          "session/set_config_option",
          { sessionId, configId, value },
          Math.max(1, deadline - Date.now()),
        )
        .catch(() => undefined);
      if (selected === undefined) partial = true;
      else if (isRecord(selected)) this.#projection.loadModelState(selected["configOptions"]);
      const levels =
        thoughtId === undefined
          ? []
          : Date.now() >= deadline
            ? undefined
            : await this.#acceptedLevels(thoughtId, deadline);
      // `undefined` means the level read did not complete; leaving the field absent keeps it
      // unknown rather than claiming this model offers no level.
      if (levels === undefined) partial = true;
      else if (levels.length > 0) model.reasoningLevels = levels;
      models.push(model);
    }
    if (models.length < values.length) {
      // Leave unprobed models visible without levels so a short deadline never claims they are gone.
      for (const value of values.slice(models.length)) {
        models.push({ provider: null, id: value, name: names.get(value) ?? value });
      }
    }
    if (originalModel !== undefined && Date.now() < deadline)
      await this.#client
        .request(
          "session/set_config_option",
          { sessionId, configId, value: originalModel },
          Math.max(1, deadline - Date.now()),
        )
        .catch(() => undefined);
    if (thoughtId !== undefined && originalLevel !== null && Date.now() < deadline)
      await this.#client
        .request(
          "session/set_config_option",
          { sessionId, configId: thoughtId, value: originalLevel },
          Math.max(1, deadline - Date.now()),
        )
        .catch(() => undefined);
    return { models, partial };
  }

  /** Levels this model accepts; `undefined` when the read was not a refusal and should not trim. */
  async #acceptedLevels(configId: string, deadline: number): Promise<string[] | undefined> {
    const sessionId = this.#session;
    if (sessionId === null) return undefined;
    const offered = this.#projection.offeredLevels();
    const accepted: string[] = [];
    for (const level of offered) {
      if (Date.now() >= deadline) return undefined;
      try {
        await this.#client.request(
          "session/set_config_option",
          { sessionId, configId, value: level },
          Math.max(1, deadline - Date.now()),
        );
        accepted.push(level);
      } catch (error) {
        // A JSON-RPC refusal is the agent's own per-model restriction. Anything else may be a
        // transport failure, where an empty result would falsely report every level as gone.
        if (!(error instanceof AcpRpcError)) return undefined;
      }
    }
    return accepted;
  }

  /**
   * Removes the conversation a metadata launch created. `session/close` is the supported cleanup
   * when the agent advertises it; `session/delete` removes it from `session/list` where offered.
   * A failed cleanup must not fail the catalog.
   */
  async discardSession(timeoutMs = this.#request.readyTimeoutMs): Promise<void> {
    const sessionId = this.#session;
    if (sessionId === null || this.#closed || timeoutMs <= 0) return;
    if (this.#closeSessionSupported) {
      await this.#client
        .request("session/close", { sessionId }, Math.max(1, timeoutMs))
        .catch(() => undefined);
      return;
    }
    if (!this.#deleteSessionSupported) return;
    await this.#client
      .request("session/delete", { sessionId }, Math.max(1, timeoutMs))
      .catch(() => undefined);
  }

  async #prepare(): Promise<void> {
    try {
      const timeout = this.#request.readyTimeoutMs;
      const initialized = await this.#client.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "corral", version: "1.0.0" },
        },
        timeout,
      );
      this.#deleteSessionSupported =
        isRecord(initialized) &&
        isRecord(initialized["agentCapabilities"]) &&
        isRecord(initialized["agentCapabilities"]["sessionCapabilities"]) &&
        isRecord(initialized["agentCapabilities"]["sessionCapabilities"]["delete"]);
      this.#closeSessionSupported =
        isRecord(initialized) &&
        isRecord(initialized["agentCapabilities"]) &&
        isRecord(initialized["agentCapabilities"]["sessionCapabilities"]) &&
        isRecord(initialized["agentCapabilities"]["sessionCapabilities"]["close"]);
      const mcpServers = this.#mcpServers();
      const resumedId = this.#request.how === "resume" ? this.#request.agentSessionId : null;
      let firstStart = true;
      if (resumedId !== null) {
        const importHistory = this.#request.hasPersistedHistory !== true;
        // Set before the request: the replay's notifications are filtered by this id.
        this.#session = resumedId;
        this.#projection.beginHistory(importHistory);
        const result = await this.#client.request(
          "session/load",
          { sessionId: resumedId, cwd: this.#request.cwd, mcpServers },
          timeout,
        );
        this.#projection.endHistory();
        if (isRecord(result)) this.#projection.loadModelState(result["configOptions"]);
        firstStart = importHistory && !this.#projection.historySawUser;
      } else {
        if (this.timeline.state.startupPhase === "starting") {
          this.timeline.setState({ startupPhase: "connecting" });
        }
        const result = await this.#client.request(
          "session/new",
          { cwd: this.#request.cwd, mcpServers },
          timeout,
        );
        if (!isRecord(result)) throw new Error("session/new answered no session object");
        const sessionId = stringField(result, "sessionId");
        if (sessionId === undefined) throw new Error("session/new answered no session id");
        this.#session = sessionId;
        this.#request.onAgentSessionId?.(sessionId);
        this.#projection.loadModelState(result["configOptions"]);
      }
      // A model-only launch has no stored `selection`; the expected ref still has to be applied
      // before the first prompt, including when a stop/restart resumes the ACP conversation.
      const expected = this.#request.expectedModel;
      if (expected !== undefined) {
        const current = this.timeline.state.model;
        if (
          current === null ||
          current.provider !== expected.provider ||
          current.id !== expected.id
        ) {
          try {
            await this.setModel(expected);
          } catch (error) {
            this.#fail(messageOf(error));
            return;
          }
        }
      }
      if (this.#closed) return;
      this.#clearReadyTimer();
      this.#hooks?.onReady?.(this);
      this.#ready.resolve();
      const prompt = firstStart ? this.#request.prompt : null;
      if (this.#request.sendInitialPrompt !== undefined) this.#request.sendInitialPrompt(prompt);
      else if (prompt !== null) this.send(prompt, "prompt");
    } catch (error) {
      const detail = messageOf(error);
      if (
        this.#request.strictResume === true &&
        /not found|unknown session|no session|does not exist/i.test(detail)
      ) {
        this.#fail(
          new ChatNativeSessionNotFoundError(this.#name === "antigravity" ? "antigravity" : "acp"),
        );
        return;
      }
      this.#fail(detail);
    }
  }

  /** Corral's `/mcp` endpoint as an ACP HTTP server, carrying the launch's scoped bearer. */
  #mcpServers(): {
    type: "http";
    name: string;
    url: string;
    headers: { name: string; value: string }[];
  }[] {
    const url = this.#request.env["CORRAL_MCP_URL"];
    const token = this.#request.env["CORRAL_MCP_TOKEN"];
    if (url === undefined || url === "" || token === undefined || token === "") return [];
    return [
      {
        type: "http",
        name: "corral",
        url,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }],
      },
    ];
  }

  #onNotification(method: string, params: unknown): void {
    if (this.#closed || method !== "session/update" || !isRecord(params)) return;
    if (this.#session !== null && stringField(params, "sessionId") !== this.#session) return;
    const update = params["update"];
    if (!isRecord(update)) return;
    this.#runActions(this.#projection.apply(update));
  }

  #onRequest(method: string, params: unknown): unknown {
    if (method !== "session/request_permission")
      throw new Error(`${this.#name} asked for unsupported client method ${method}`);
    const requestId = `p${(this.#permissionCounter += 1)}`;
    const request = this.#projection.permissionRequest(requestId, params);
    if (request === undefined) return { outcome: { outcome: "cancelled" } };
    const delay = Math.max(0, request.expiresAt - Date.now());
    const timer = setTimeout(() => this.#expire(request.itemId), delay);
    timer.unref();
    this.#dialogTimers.set(request.itemId, timer);
    const toolCall =
      isRecord(params) && isRecord(params["toolCall"]) ? params["toolCall"] : undefined;
    const title = toolCall === undefined ? undefined : stringField(toolCall, "title");
    this.#request.onStatus(
      agentStatus(
        "blocked",
        Date.now(),
        title === undefined ? { kind: "permission" } : { kind: "permission", message: title },
      ),
    );
    return request.response;
  }

  #expire(itemId: string): void {
    const requestId = this.#projection.expire(itemId);
    this.#clearDialogTimer(itemId);
    if (requestId === undefined) return;
    this.#request.onStatus(agentStatus("working", Date.now()));
  }

  #runActions(actions: readonly AcpAction[]): void {
    for (const action of actions) {
      switch (action.type) {
        case "dialog-opened": {
          this.#clearDialogTimer(action.itemId);
          const timer = setTimeout(
            () => this.#expire(action.itemId),
            Math.max(0, action.expiresAt - Date.now()),
          );
          timer.unref();
          this.#dialogTimers.set(action.itemId, timer);
          break;
        }
        case "dialog-closed":
          this.#clearDialogTimer(action.itemId);
          break;
        case "status": {
          const extra: { kind?: "permission" | "question"; message?: string } = {};
          if (action.kind !== undefined) extra.kind = action.kind;
          if (action.message !== undefined) extra.message = action.message;
          this.#request.onStatus(agentStatus(action.state, Date.now(), extra));
          break;
        }
      }
    }
  }

  #clearDialogTimer(itemId: string): void {
    const timer = this.#dialogTimers.get(itemId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.#dialogTimers.delete(itemId);
  }

  #onClientExit(reason: string | null): void {
    this.#finish(reason ?? (this.#stopping ? null : (this.#failureReason ?? null)));
  }

  #finish(reason: string | null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearReadyTimer();
    for (const itemId of this.#dialogTimers.keys()) this.#clearDialogTimer(itemId);
    this.#ready.reject(this.#failureError ?? new Error(reason ?? "the chat frontend stopped"));
    if (reason !== null && !this.#stopping) {
      this.#request.onStatus(agentStatus("error", Date.now(), { message: reason }));
      this.#projection.fail(reason);
    } else {
      this.#projection.expireAll();
    }
    this.#request.writer.release();
    this.timeline.close();
    this.#resolveExited?.();
    this.#request.onExit(reason);
  }

  #fail(reason: string | Error): void {
    if (this.#closed || this.#stopping) return;
    const message = typeof reason === "string" ? reason : reason.message;
    this.#failureReason ??= message;
    if (typeof reason !== "string") this.#failureError ??= reason;
    void this.#client.stop();
  }

  #clearReadyTimer(): void {
    if (this.#readyTimer === undefined) return;
    clearTimeout(this.#readyTimer);
    this.#readyTimer = undefined;
  }

  #unavailable(): ChatUnavailableError {
    return new ChatUnavailableError(
      this.#failureReason ?? "the chat frontend is not running",
      "exited",
    );
  }
}

function seconds(milliseconds: number): string {
  return `${Math.max(1, Math.round(milliseconds / 1000))}s`;
}

/**
 * The ACP launch argv: the configured executable's own argv only. The conversation, model and
 * thinking level are ACP requests or session config options, never launch flags.
 */
export function acpChatArgs(_facts: ChatLaunchFacts): string[] {
  return [];
}

/**
 * A configured local ACP agent as one structured chat driver. Its executable and argv arrive as
 * the launch's private spec, so the registry entry is shared by every `acpAgents.<id>`; the
 * session's id names the agent in driver messages.
 */
export const acpChatDriver: ChatDriverRegistration = {
  requiresPreparationSignal: true,
  capabilities: {
    steer: false,
    followUp: true,
    approvals: true,
    modelSwitch: true,
    reasoningLevels: true,
    attachments: true,
    slashCommands: true,
    skills: false,
  },
  args: acpChatArgs,
  create: (launch) => new AcpDriver(launch, launch.acpAgentId ?? "acp"),
};
