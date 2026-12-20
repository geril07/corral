import type {
  ChatAnswer,
  ChatModelRef,
  ChatModelSelection,
  ChatSessionState,
} from "@corral/protocol/chat";
import {
  projectComposerContextForProvider,
  type ReviewCommentRecord,
} from "@corral/protocol/composer-context";
import { readFileSync } from "node:fs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  ChatModelUnsupportedError,
  ChatReasoningUnsupportedError,
  ChatRequestUnknownError,
  ChatUnavailableError,
  PiCommandError,
  agentStatus,
  messageOf,
} from "./chat-errors.ts";
import { PiProjection, type PiAction } from "./pi-projection.ts";
import {
  expandPiSkillMentions,
  parsePiDiscoveredCommands,
  toOfferedPiSkills,
  type DiscoveredPiSkill,
} from "./pi-commands.ts";
import { collectSkillMentions, handoffEndOffset } from "./skill-mentions.ts";
import { readNativeHistory, type ChatNativeHistory } from "./chat-reconcile.ts";
import { pi } from "../agents/pi.ts";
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
import {
  PiLineReader,
  command,
  objectField,
  recordsField,
  stringField,
  stringsField,
  typeOf,
  type PiRecord,
} from "./pi-record.ts";
import type { ChatTimeline } from "./timeline.ts";

/** What pi's chat frontend is started with: the resolved launch and the supervision deadlines. */
export interface PiDriverRequest extends ChatDriverLaunch, ChatTimeouts {}

interface PiImageContent {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

/** Images travel in pi's own `images` array; other files become a path reference in the text. */
function piImages(
  attachments: readonly ChatDispatchAttachment[] | undefined,
): PiImageContent[] | undefined {
  const images: PiImageContent[] = [];
  for (const attachment of attachments ?? []) {
    if (!isChatImageMime(attachment.mimeType)) continue;
    images.push({
      type: "image",
      data: readFileSync(attachment.storagePath).toString("base64"),
      mimeType: attachment.mimeType.toLowerCase(),
    });
  }
  return images.length === 0 ? undefined : images;
}

function piMessage(
  text: string,
  attachments: readonly ChatDispatchAttachment[] | undefined,
): string {
  const references = (attachments ?? [])
    .filter((attachment) => !isChatImageMime(attachment.mimeType))
    .map(
      (attachment) =>
        `Attached file: ${attachment.filename ?? attachment.id} (${attachment.storagePath})`,
    );
  if (references.length === 0) return text;
  return text.length === 0 ? references.join("\n") : `${text}\n\n${references.join("\n")}`;
}

interface PiTurnBoundary {
  generation: number;
  accepted: boolean;
  started: boolean;
  candidate: boolean;
  aborted: boolean;
  compacting: boolean;
  retrying: boolean;
  pendingSteers: number;
  uncertainSteer: boolean;
  probing: boolean;
  boundary: PromiseWithResolvers<"settled" | "aborted">;
}

/**
 * One chat session's live frontend: the pi RPC child, the JSONL client (hand-written against
 * `pi --mode rpc`, no pi dependency), and the chat timeline the contract streams.
 *
 * Framing and lifecycle follow pi's documented rules: only LF ends a record, stdout is read
 * continuously, commands carry ids their responses repeat, stderr is drained and discarded,
 * and stdin honours backpressure. Supervision follows the naming run: an own process group,
 * the group killed on stop, and the pid recorded so a restarted server never leaves two writers
 * on one pi session.
 */
export class PiDriver implements ChatDriver {
  readonly timeline: ChatTimeline;
  readonly #request: PiDriverRequest;
  readonly #projection: PiProjection;
  readonly #reader = new PiLineReader();
  readonly #prepared = Promise.withResolvers<void>();
  readonly #pending = new Map<
    string,
    { command: string; resolve: (data: PiRecord) => void; reject: (error: Error) => void }
  >();
  readonly #dialogTimers = new Map<string, NodeJS.Timeout>();
  #child: ChildProcessWithoutNullStreams | undefined;
  #commandCounter = 0;
  #writes: Promise<void> = Promise.resolve();
  #stdinEnded = false;
  #readyTimer: NodeJS.Timeout | undefined;
  #closed = false;
  #stopping = false;
  #failureReason: string | undefined;
  #exited: Promise<void> = Promise.resolve();
  #resolveExited: (() => void) | undefined;
  #turnBoundary: PiTurnBoundary | null = null;
  #activityGeneration = 0;
  #recoverySteers = 0;
  #uncertainRecoverySteer = false;
  #recoveryCompacting = false;
  #recoveryRetrying = false;
  #skillsByName = new Map<string, DiscoveredPiSkill>();

  constructor(request: PiDriverRequest) {
    this.#request = request;
    // Ordinary chat consumers observe failure through onExit, not this optional readiness seam.
    void this.#prepared.promise.catch(() => undefined);
    // The service's timeline, built from the reserved sequence floor (its start is not ours).
    this.timeline = request.timeline;
    this.#projection = new PiProjection(this.timeline, {
      now: () => Date.now(),
      dialogTimeoutMs: request.dialogTimeoutMs,
    });
  }

  /** Metadata readers await preparation without sending a prompt or opening a saved session. */
  whenReady(): Promise<void> {
    return this.#prepared.promise;
  }

  /**
   * The native history as prompt turns. pi's entries carry no stable prompt id, so reconciliation
   * falls back to normalized prompt text.
   */
  async readHistory(): Promise<ChatNativeHistory | null> {
    if (this.#closed) return null;
    await this.#prepared.promise.catch(() => undefined);
    if (this.#closed) return null;
    try {
      const messages = await this.#requestCommand("get_messages");
      if (this.#closed) return null;
      return readNativeHistory((timeline) => {
        new PiProjection(timeline, {
          now: () => Date.now(),
          dialogTimeoutMs: this.#request.dialogTimeoutMs,
        }).loadHistory(recordsField(messages, "messages"));
      });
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

  /** Spawns the child and starts loading its history and session state. Never throws for the spawn. */
  start(): void {
    this.#exited = new Promise((resolve) => (this.#resolveExited = resolve));
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.#request.command, this.#request.args, {
        cwd: this.#request.cwd,
        env: this.#request.env,
        stdio: ["pipe", "pipe", "pipe"],
        // Its own process group, so stopping it stops the tools and extensions it started too.
        detached: process.platform !== "win32",
      });
    } catch (error) {
      this.#finish(`could not start ${this.#request.command}: ${messageOf(error)}`);
      return;
    }
    this.#child = child;
    if (child.pid !== undefined) this.#request.writer.record(child.pid);
    child.stdin.on("error", () => {
      // The child stopped reading: treated like a closed stdin, not an uncaught stream error.
      this.#stdinEnded = true;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.#onStdout(chunk));
    // Drained, never logged: stderr is diagnostics and may repeat a prompt or a credential.
    child.stderr.resume();
    child.once("error", (error) =>
      this.#finish(`could not start ${this.#request.command}: ${messageOf(error)}`),
    );
    // `close`, not `exit`: it also fires when the spawn itself failed (no pid, no exit).
    child.once("close", (code, signal) => this.#onClose(code, signal));
    this.#readyTimer = setTimeout(
      () => this.#fail(`pi did not answer within ${seconds(this.#request.readyTimeoutMs)}`),
      Math.max(1, this.#request.readyTimeoutMs),
    );
    void this.#prepare();
  }

  /**
   * Stops the child the way the naming run stops its own: stop waiting on dialogs, close stdin
   * (pi exits in order, and on pi 1.4.0 even mid-turn), wait to the deadline, then kill the group.
   */
  async stop(): Promise<void> {
    if (this.#closed) {
      await this.#exited;
      return;
    }
    this.#stopping = true;
    for (const itemId of this.#projection.expireAll()) this.#cancelDialog(itemId);
    this.#rejectPending("the chat frontend stopped");
    const child = this.#child;
    if (child === undefined || child.exitCode !== null) {
      this.#finish(null);
      await this.#exited;
      return;
    }
    this.#stdinEnded = true;
    try {
      child.stdin.end();
    } catch {
      // Already closed; the exit handler decides what happens next.
    }
    const exited = await this.#waitForClose();
    if (!exited) {
      this.#kill();
      const killed = await this.#waitForClose();
      // SIGKILL to the group is immediate; a process that outlives it is abandoned, and its
      // recorded pid stays so the next start stops it before spawning another writer.
      if (!killed) this.#finish(this.#failureReason ?? null);
    }
    await this.#exited;
  }

  /** Puts the message on pi's wire; the command's answer is the delivery outcome. */
  send(
    text: string,
    mode: "prompt" | "steer",
    _selection?: ChatModelSelection | null,
    attachments?: readonly ChatDispatchAttachment[],
    acceptedAt = Date.now(),
    reviewComments?: readonly ReviewCommentRecord[],
  ): ChatSendReceipt {
    if (mode === "steer") {
      this.#recoverySteers += 1;
      this.#activityGeneration += 1;
    }
    // Read blobs before the user item exists: a missing file is a refused send, not a claim that
    // the agent saw it.
    const baseWireText = projectComposerContextForProvider(text, attachments, reviewComments);
    const message = piMessage(baseWireText, attachments);
    const images = piImages(attachments);
    const turn =
      mode === "prompt"
        ? (this.#turnBoundary = {
            generation: 0,
            accepted: false,
            started: false,
            candidate: false,
            aborted: false,
            compacting: false,
            retrying: false,
            pendingSteers: 0,
            uncertainSteer: false,
            probing: false,
            boundary: Promise.withResolvers<"settled" | "aborted">(),
          })
        : this.#turnBoundary;
    if (mode === "steer" && turn !== null) {
      turn.pendingSteers += 1;
      turn.generation += 1;
    }
    const itemId = this.#projection.userMessage(
      text,
      attachments?.map((attachment) => toAttachmentRef(attachment)),
      {
        acceptedAt,
        ...(mode === "steer" ? { steer: true as const } : {}),
      },
      reviewComments,
    );
    const type = mode === "steer" ? "steer" : "prompt";
    const mentionsFrom = handoffEndOffset(text);
    const mentions = collectSkillMentions(text, mentionsFrom);
    const dispatchCommand = async (): Promise<PiRecord> => {
      if (mentions.some((mention) => !this.#skillsByName.has(mention.name))) {
        const refreshed = await this.#requestCommand("get_commands").catch(() => undefined);
        if (refreshed !== undefined && !this.#closed) this.#applyDiscoveredCommands(refreshed);
      }
      const expanded = expandPiSkillMentions(text, this.#skillsByName, mentionsFrom);
      const wireText = projectComposerContextForProvider(expanded, attachments, reviewComments);
      const wireMessage = wireText === baseWireText ? message : piMessage(wireText, attachments);
      return this.#requestCommand(type, {
        message: wireMessage,
        ...(images === undefined ? {} : { images }),
      });
    };
    const outcome = (
      mentions.length > 0
        ? dispatchCommand()
        : this.#requestCommand(type, {
            message,
            ...(images === undefined ? {} : { images }),
          })
    ).then(
      () => {
        if (mode === "steer") {
          this.#recoverySteers -= 1;
          this.#activityGeneration += 1;
          this.#request.onRecoveryOpportunity?.();
        }
        if (turn !== null && this.#turnBoundary === turn) {
          if (mode === "prompt") turn.accepted = true;
          if (mode === "steer") turn.pendingSteers -= 1;
          this.#probeBoundary(turn);
        }
        return null;
      },
      (error: unknown) => {
        if (mode === "steer") {
          this.#recoverySteers -= 1;
          this.#activityGeneration += 1;
          if (!(error instanceof PiCommandError)) this.#uncertainRecoverySteer = true;
          this.#request.onRecoveryOpportunity?.();
        }
        // The words are in the timeline; the failure is a visible error next to them, not a lost
        // send. A `success:false` answer is a refusal; a lost pipe is only unconfirmed.
        const description =
          error instanceof PiCommandError
            ? "pi did not accept the message"
            : "Could not confirm whether pi accepted the message";
        this.#projection.rejectedCommand(`${description}: ${messageOf(error)}`);
        if (turn !== null && this.#turnBoundary === turn) {
          if (mode === "steer") {
            turn.pendingSteers -= 1;
            if (!(error instanceof PiCommandError)) turn.uncertainSteer = true;
            this.#probeBoundary(turn);
          } else if (mode === "prompt" && error instanceof PiCommandError) {
            this.#turnBoundary = null;
          }
        }
        return error instanceof Error ? error : new Error(messageOf(error));
      },
    );
    return {
      id: itemId,
      outcome,
      ...(mode === "prompt" && turn !== null ? { boundary: turn.boundary.promise } : {}),
    };
  }

  /** Stops the turn; pending dialogs are cancelled first so an abort cannot wait on one forever. */
  async abort(): Promise<void> {
    for (const itemId of this.#projection.expireAll()) this.#cancelDialog(itemId);
    await this.#requestCommand("abort");
  }

  /** Answers a pending request; throws when the item is not waiting for an answer. */
  respond(itemId: string, value: ChatAnswer): void {
    const response = this.#projection.respond(itemId, value);
    if (response === undefined) throw new ChatRequestUnknownError(itemId);
    this.#clearDialogTimer(itemId);
    void this.#write(response).catch(() => undefined);
    this.#request.onStatus(agentStatus("working", Date.now()));
  }

  async setModel(model: ChatModelRef): Promise<void> {
    const provider = model.provider ?? this.timeline.state.model?.provider;
    if (provider === null || provider === undefined) {
      throw new ChatModelUnsupportedError(model, `pi needs a provider for model ${model.id}`);
    }
    const data = await this.#modelCommand("set_model", { provider, modelId: model.id }).catch(
      (error: unknown) => {
        // A dead frontend is CHAT_UNAVAILABLE, not an unsupported model.
        if (error instanceof ChatUnavailableError) throw error;
        throw new ChatModelUnsupportedError(model, messageOf(error));
      },
    );
    this.timeline.setState({
      model: {
        provider,
        id: typeof data["id"] === "string" ? data["id"] : model.id,
        name: typeof data["name"] === "string" ? data["name"] : model.id,
      },
      reasoning: null,
      reasoningLevels: [],
      reasoningStatus: "loading",
    });
    // pi's thinking levels belong to the model in effect (`xhigh`/`max` appear only where the
    // model supports them), so the level and the accepted list are re-read after the switch. The
    // model change itself has succeeded: a failed refresh must not report it as refused, and a
    // dead frontend surfaces on the next command.
    try {
      await this.#refreshModelState();
    } catch {
      if (!this.#closed) this.timeline.setState({ reasoningStatus: "error" });
    }
  }

  /** What the model in effect reports about reasoning: the level it runs at and the levels it takes. */
  async #refreshModelState(): Promise<void> {
    const [state, levels] = await Promise.all([
      this.#modelCommand("get_state"),
      this.#modelCommand("get_available_thinking_levels"),
    ]);
    if (this.#closed) return;
    this.timeline.setState({
      reasoning: stringField(state, "thinkingLevel") ?? null,
      reasoningLevels: stringsField(levels, "levels"),
      reasoningStatus: "ready",
    });
  }

  /**
   * Sets the level and reads it back: pi may accept a command and clamp the level to one the model
   * takes, so the reported value is `get_state`'s, never the requested string. A level it did not
   * keep is a refusal, so the caller does not claim it ran.
   */
  async setReasoning(level: string): Promise<void> {
    await this.#modelCommand("set_thinking_level", { level }).catch((error: unknown) => {
      if (error instanceof ChatUnavailableError) throw error;
      throw new ChatReasoningUnsupportedError(level, messageOf(error));
    });
    let applied: string | null;
    try {
      const state = await this.#modelCommand("get_state");
      applied = stringField(state, "thinkingLevel") ?? null;
    } catch (error) {
      if (error instanceof ChatUnavailableError) throw error;
      throw new ChatReasoningUnsupportedError(
        level,
        `pi did not confirm the level: ${messageOf(error)}`,
      );
    }
    this.timeline.setState({ reasoning: applied });
    if (applied !== level)
      throw new ChatReasoningUnsupportedError(
        level,
        `pi kept ${applied ?? "its own default"} instead`,
      );
  }

  /** The start-up commands whose answers load state and, on first import only, native history. */
  async #prepare(): Promise<void> {
    try {
      const skipHistory = this.#request.hasPersistedHistory === true;
      const [state, models, levels, messages, commands] = await Promise.all([
        this.#requestCommand("get_state"),
        this.#requestCommand("get_available_models"),
        this.#requestCommand("get_available_thinking_levels"),
        skipHistory ? Promise.resolve(undefined) : this.#requestCommand("get_messages"),
        this.#requestCommand("get_commands").catch(() => undefined),
      ]);
      if (this.#closed) return;
      if (commands !== undefined) this.#applyDiscoveredCommands(commands);
      if (this.#request.strictResume) {
        const expected = this.#request.agentSessionId;
        const stateId = stringField(state, "sessionId");
        const sessionFile = stringField(state, "sessionFile");
        if (
          expected === null ||
          stateId !== expected ||
          sessionFile === undefined ||
          !(sessionFile.endsWith(`${expected}.jsonl`) || sessionFile.endsWith(`${expected}.json`))
        ) {
          this.#fail("pi opened a different session than the imported conversation");
          return;
        }
      }
      this.#clearReadyTimer();
      this.#projection.loadModelState(
        state,
        recordsField(models, "models"),
        stringsField(levels, "levels"),
      );
      let firstStart = false;
      if (!skipHistory && messages !== undefined) {
        const history = recordsField(messages, "messages");
        this.#projection.loadHistory(history);
        // The task's prompt is the work a chat task was made for. pi's own history decides whether
        // this is the first start: a conversation that already has a user message is resumed, so
        // the prompt is never handed over twice.
        firstStart = !history.some((message) => message["role"] === "user");
      }
      this.#prepared.resolve();
      const prompt = firstStart ? this.#request.prompt : null;
      if (this.#request.sendInitialPrompt !== undefined) this.#request.sendInitialPrompt(prompt);
      else if (prompt !== null) this.send(prompt, "prompt");
    } catch (error) {
      this.#fail(messageOf(error));
    }
  }

  #applyDiscoveredCommands(data: unknown): void {
    const discovered = parsePiDiscoveredCommands(data);
    this.#skillsByName = new Map(discovered.skills.map((skill) => [skill.name, skill]));
    this.timeline.setState({
      commands: discovered.commands,
      skills: toOfferedPiSkills(discovered.skills),
    });
  }

  async recoverIdle(): Promise<boolean> {
    await this.#prepared.promise;
    if (
      this.#closed ||
      this.#turnBoundary !== null ||
      this.#recoverySteers !== 0 ||
      this.#uncertainRecoverySteer ||
      this.#recoveryCompacting ||
      this.#recoveryRetrying
    )
      return false;
    const generation = this.#activityGeneration;
    try {
      const state = await this.#requestCommand("get_state", {}, this.#request.readyTimeoutMs);
      return (
        !this.#closed &&
        this.#turnBoundary === null &&
        this.#recoverySteers === 0 &&
        !this.#uncertainRecoverySteer &&
        !this.#recoveryCompacting &&
        !this.#recoveryRetrying &&
        generation === this.#activityGeneration &&
        state["isStreaming"] === false &&
        state["isCompacting"] === false &&
        state["pendingMessageCount"] === 0
      );
    } catch {
      return false;
    }
  }

  #onStdout(chunk: string): void {
    if (this.#closed) return;
    let records: PiRecord[];
    try {
      records = this.#reader.push(chunk);
    } catch (error) {
      this.#fail(messageOf(error));
      return;
    }
    for (const record of records) this.#onRecord(record);
  }

  #onRecord(record: PiRecord): void {
    if (typeOf(record) === "response") {
      this.#onResponse(record);
      return;
    }
    this.#activityGeneration += 1;
    switch (typeOf(record)) {
      case "compaction_start":
        this.#recoveryCompacting = true;
        break;
      case "compaction_end":
        this.#recoveryCompacting = false;
        break;
      case "auto_retry_start":
        this.#recoveryRetrying = true;
        break;
      case "auto_retry_end":
        this.#recoveryRetrying = false;
        break;
    }
    this.#observeBoundary(record);
    for (const action of this.#projection.apply(record)) this.#runAction(action);
    if (
      typeOf(record) === "agent_settled" ||
      typeOf(record) === "compaction_end" ||
      typeOf(record) === "auto_retry_end"
    )
      this.#request.onRecoveryOpportunity?.();
  }

  #observeBoundary(record: PiRecord): void {
    const turn = this.#turnBoundary;
    if (turn === null) return;
    switch (typeOf(record)) {
      case "agent_start":
        turn.generation += 1;
        turn.started = true;
        turn.candidate = false;
        break;
      case "agent_settled":
        turn.generation += 1;
        turn.candidate = true;
        turn.aborted = record["aborted"] === true;
        this.#probeBoundary(turn);
        break;
      case "compaction_start":
        turn.generation += 1;
        turn.compacting = true;
        break;
      case "compaction_end":
        turn.generation += 1;
        turn.compacting = false;
        this.#probeBoundary(turn);
        break;
      case "auto_retry_start":
        turn.generation += 1;
        turn.retrying = true;
        break;
      case "auto_retry_end":
        turn.generation += 1;
        turn.retrying = false;
        this.#probeBoundary(turn);
        break;
    }
  }

  #probeBoundary(turn: PiTurnBoundary): void {
    if (
      this.#closed ||
      this.#turnBoundary !== turn ||
      !turn.accepted ||
      !turn.started ||
      !turn.candidate ||
      turn.compacting ||
      turn.retrying ||
      turn.pendingSteers !== 0 ||
      turn.uncertainSteer ||
      turn.probing
    )
      return;
    turn.probing = true;
    const generation = turn.generation;
    void this.#requestCommand("get_state").then(
      (state) => {
        turn.probing = false;
        if (this.#closed || this.#turnBoundary !== turn) return;
        if (generation !== turn.generation) {
          this.#probeBoundary(turn);
          return;
        }
        if (
          state["isStreaming"] !== false ||
          state["isCompacting"] !== false ||
          state["pendingMessageCount"] !== 0
        )
          return;
        if (turn.pendingSteers !== 0 || turn.uncertainSteer || turn.compacting || turn.retrying)
          return;
        this.#turnBoundary = null;
        turn.boundary.resolve(turn.aborted ? "aborted" : "settled");
      },
      () => {
        turn.probing = false;
      },
    );
  }

  #onResponse(record: PiRecord): void {
    const id = record["id"];
    if (typeof id !== "string") return;
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    if (record["success"] === true) {
      pending.resolve(objectField(record, "data") ?? {});
    } else {
      const detail = record["error"];
      pending.reject(
        new PiCommandError(pending.command, typeof detail === "string" ? detail : "unknown error"),
      );
    }
  }

  #runAction(action: PiAction): void {
    switch (action.type) {
      case "status": {
        const extra: { kind?: "question"; message?: string } = {};
        if (action.kind !== undefined) extra.kind = action.kind;
        if (action.message !== undefined) extra.message = action.message;
        this.#request.onStatus(agentStatus(action.state, Date.now(), extra));
        return;
      }
      case "dialog-opened": {
        this.#clearDialogTimer(action.itemId);
        const delay = Math.max(0, action.expiresAt - Date.now());
        const timer = setTimeout(() => this.#expire(action.itemId), delay);
        timer.unref();
        this.#dialogTimers.set(action.itemId, timer);
        return;
      }
      case "dialog-closed":
        this.#clearDialogTimer(action.itemId);
        return;
    }
  }

  /** The server's own deadline for a request pi's extension left open. */
  #expire(itemId: string): void {
    const expired = this.#projection.expire(itemId);
    this.#clearDialogTimer(itemId);
    if (expired === undefined) return;
    this.#cancelDialog(expired.piRequestId);
    this.#request.onStatus(agentStatus("working", Date.now()));
  }

  /** Tells pi its dialog is dismissed, so the extension stops waiting for an answer. */
  #cancelDialog(piRequestId: string): void {
    // Best effort: the child may already have closed, and a dialog nobody waits on is harmless.
    void this.#write({ type: "extension_ui_response", id: piRequestId, cancelled: true }).catch(
      () => undefined,
    );
  }

  #clearDialogTimer(itemId: string): void {
    const timer = this.#dialogTimers.get(itemId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.#dialogTimers.delete(itemId);
  }

  #requestCommand(
    type: string,
    fields: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<PiRecord> {
    if (this.#closed) return Promise.reject(this.#unavailable());
    const id = `c${(this.#commandCounter += 1)}`;
    const answer = new Promise<PiRecord>((resolve, reject) => {
      this.#pending.set(id, { command: type, resolve, reject });
    });
    void this.#write(command(id, type, fields)).catch((error: unknown) => {
      const pending = this.#pending.get(id);
      this.#pending.delete(id);
      pending?.reject(error instanceof Error ? error : new Error(messageOf(error)));
    });
    if (timeoutMs === undefined) return answer;
    const timer = setTimeout(
      () => {
        const pending = this.#pending.get(id);
        this.#pending.delete(id);
        pending?.reject(new Error(`pi did not answer ${type}`));
      },
      Math.max(1, timeoutMs),
    );
    timer.unref();
    return answer.finally(() => clearTimeout(timer));
  }

  async #modelCommand(type: string, fields: Record<string, unknown> = {}): Promise<PiRecord> {
    // A late mutation could otherwise overtake the next prompt after a timeout. Kill the frontend
    // before its pending command settles so the service queue never releases an ambiguous writer.
    const timer = setTimeout(
      () => this.#fail(`pi did not answer ${type} within ${seconds(this.#request.readyTimeoutMs)}`),
      Math.max(1, this.#request.readyTimeoutMs),
    );
    timer.unref();
    try {
      return await this.#requestCommand(type, fields);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One command on stdin, in order; waits for `drain` rather than buffering without bound. */
  #write(record: PiRecord): Promise<void> {
    const stdin = this.#child?.stdin;
    if (stdin === undefined || stdin.destroyed || this.#closed || this.#stdinEnded)
      return Promise.reject(this.#unavailable());
    const line = `${JSON.stringify(record)}\n`;
    // `then(run, run)`: one failed write must not leave the chain rejected for every later command.
    const run = () =>
      new Promise<void>((resolve, reject) => {
        if (stdin.destroyed || this.#stdinEnded || this.#closed) {
          reject(this.#unavailable());
          return;
        }
        let flushed: boolean;
        try {
          flushed = stdin.write(line, (error) => {
            if (error) reject(error);
          });
        } catch (error) {
          this.#stdinEnded = true;
          reject(error instanceof Error ? error : this.#unavailable());
          return;
        }
        if (flushed) {
          resolve();
          return;
        }
        // Backpressure: wait for the buffer to drain; a pipe that closes settles the write too.
        const settle = () => {
          stdin.off("drain", settle);
          stdin.off("close", settle);
          resolve();
        };
        stdin.once("drain", settle);
        stdin.once("close", settle);
      });
    this.#writes = this.#writes.then(run, run);
    return this.#writes;
  }

  #onClose(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#closed) return;
    // Flush what did not end in LF: a truncated record is a parse failure the user should see,
    // not a silently dropped event (and not a clean exit either).
    let tail: PiRecord[] = [];
    try {
      tail = this.#reader.finish();
    } catch (error) {
      this.#failureReason ??= messageOf(error);
    }
    for (const record of tail) this.#onRecord(record);
    // A stop the server asked for has no reason to report, whatever failed on the way out.
    const reason = this.#stopping
      ? null
      : (this.#failureReason ?? `pi exited unexpectedly (${exitOf(code, signal)})`);
    this.#finish(reason);
  }

  /**
   * The child is gone, or was never started: stop streaming, say why, end the watches and tell
   * the session service. Every path out of the driver goes through here exactly once.
   */
  #finish(reason: string | null): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#prepared.reject(new Error(reason ?? "the chat frontend stopped"));
    this.#stdinEnded = true;
    this.#clearReadyTimer();
    for (const itemId of this.#dialogTimers.keys()) this.#clearDialogTimer(itemId);
    this.#rejectPending(reason ?? "the chat frontend stopped");
    if (reason !== null) {
      // A failed frontend reports `error`, which outlives the process, so the sidebar and the
      // stopped-session pane say what happened instead of falling back to "no status".
      this.#request.onStatus(agentStatus("error", Date.now(), { message: reason }));
      this.#projection.fail(reason);
    }
    this.#projection.expireAll();
    // An abandoned process may still write the session file; its record is what stops the next one.
    if (
      this.#child === undefined ||
      this.#child.exitCode !== null ||
      this.#child.signalCode !== null
    )
      this.#request.writer.release();
    this.timeline.close();
    this.#resolveExited?.();
    this.#request.onExit(reason);
  }

  /** Ends the frontend with a visible reason, killing the child if it is still there. */
  #fail(reason: string): void {
    if (this.#closed || this.#stopping) return;
    this.#failureReason ??= reason;
    const child = this.#child;
    if (child === undefined || child.exitCode !== null) {
      this.#finish(this.#failureReason);
      return;
    }
    this.#kill();
    // A descendant holding the pipes open must not keep the session looking alive.
    const timer = setTimeout(() => this.#finish(this.#failureReason ?? reason), 2000);
    timer.unref();
  }

  #kill(): void {
    const pid = this.#child?.pid;
    try {
      if (process.platform !== "win32" && pid !== undefined) {
        process.kill(-pid, "SIGKILL");
        return;
      }
    } catch {
      // The group is gone; the child handle still knows how to stop it.
    }
    this.#child?.kill("SIGKILL");
  }

  #waitForClose(): Promise<boolean> {
    return Promise.race([
      this.#exited.then(() => true),
      new Promise<boolean>((resolve) =>
        setTimeout(() => resolve(false), Math.max(1, this.#request.exitGraceMs)).unref(),
      ),
    ]);
  }

  #clearReadyTimer(): void {
    if (this.#readyTimer === undefined) return;
    clearTimeout(this.#readyTimer);
    this.#readyTimer = undefined;
  }

  #rejectPending(detail: string): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) entry.reject(new ChatUnavailableError(detail, "exited"));
  }

  #unavailable(): ChatUnavailableError {
    return new ChatUnavailableError(
      this.#failureReason ?? "the chat frontend is not running",
      "exited",
    );
  }

  /** The session state the chat contract reports, for tests and the service. */
  get state(): ChatSessionState {
    return this.timeline.state;
  }
}

function exitOf(code: number | null, signal: NodeJS.Signals | null): string {
  if (code !== null) return `code ${code}`;
  return signal === null ? "no exit code" : `signal ${signal}`;
}

function seconds(milliseconds: number): string {
  return `${Math.max(1, Math.round(milliseconds / 1000))}s`;
}

/**
 * pi's chat argv: RPC mode, the launch model on a new conversation, and the session id. pi's
 * `--session-id` opens the conversation or creates it, so a resume and a start name the same flag;
 * there is no prompt argument, because RPC rejects the TUI's `@file` prompt shape — the prompt
 * travels as a `prompt` command once the child has said whether it has a conversation.
 */
export function piChatArgs(facts: ChatLaunchFacts): string[] {
  const id = facts.agentSessionId;
  const strict = facts.strictResume === true && id !== null;
  return [
    "--mode",
    "rpc",
    ...(facts.how === "start" ? pi.launchArgs(facts.model, facts.provider) : []),
    // `--session-id` creates a missing conversation; an import must use the lookup form so a
    // removed source is a refusal rather than a fresh session.
    ...(strict
      ? ["--session", id]
      : facts.how === "resume" && id !== null
        ? pi.resumeArgs(id)
        : pi.startArgs(id)),
  ];
}

/**
 * pi as one chat driver. pi has no session-file lock, so Corral never lets a chat frontend and a
 * TUI share one session.
 * Its dialogs are the contract's user requests, its events carry status, and the model in effect
 * reports the thinking levels it takes.
 */
export const piChatDriver: ChatDriverRegistration = {
  requiresPreparationSignal: true,
  capabilities: {
    steer: true,
    followUp: true,
    approvals: true,
    modelSwitch: true,
    reasoningLevels: true,
    attachments: true,
    slashCommands: true,
    skills: true,
  },
  args: piChatArgs,
  create: (launch) => new PiDriver(launch),
};
