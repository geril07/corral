import type { ChatNotice, ChatStreamMessage } from "@corral/protocol/chat";
import { SerialQueue } from "../tasks/serial-queue.ts";
import type { TerminalRegistry } from "../terminals/terminal-registry.ts";
import type { TerminalScreen } from "../terminals/headless-terminal.ts";
import type { OpenCodeServerAddress } from "./opencode-server.ts";
import { readOpenCodePending } from "./opencode-pending.ts";
import { OpenCodeTerminalReader } from "./opencode-terminal-reader.ts";
import {
  classifyTerminalPrompt,
  composerHoldsText,
  needsBracketedPaste,
  normalizePasteText,
  terminalChatTextRefusal,
  type TerminalComposerGeometry,
} from "./terminal-prompt.ts";
import { emptyChatState, ChatTimeline } from "./timeline.ts";

/** What the terminal-backed chat needs from a session at one moment. */
export type TerminalChatTarget =
  | {
      kind: "available";
      terminalId: string;
      conversationId: string;
      server: OpenCodeServerAddress;
      /** Opaque to the client; send echoes it and the server compares it to the current target. */
      binding: string;
    }
  | { kind: "unavailable"; message: string };

export class TerminalChatRefusalError extends Error {
  /** True when the native message may already have been submitted; the client keeps the draft. */
  readonly uncertain: boolean;

  constructor(message: string, options: { uncertain?: boolean } = {}) {
    super(message);
    this.name = "TerminalChatRefusalError";
    this.uncertain = options.uncertain === true;
  }
}

export interface TerminalChatServiceOptions {
  terminals: TerminalRegistry;
  /** Undefined only for an unknown session; every live session answers with available or a reason. */
  target(sessionId: string): TerminalChatTarget | undefined;
  /** Yields the target now and after every identity, terminal or launch change. */
  watchTargets(
    sessionId: string,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<TerminalChatTarget | undefined>;
}

/**
 * The terminal-backed chat presentation: a read-only transcript of the conversation the running
 * TUI shows, and guarded sends through that TUI's own PTY. It deliberately shares no write path
 * with `ChatService`: this view cannot create a session, prompt, abort, answer or switch a model,
 * because the TUI process remains the conversation's one writer.
 */
export class TerminalChatService {
  readonly #terminals: TerminalRegistry;
  readonly #target: (sessionId: string) => TerminalChatTarget | undefined;
  readonly #watchTargets: (
    sessionId: string,
    signal: AbortSignal | undefined,
  ) => AsyncGenerator<TerminalChatTarget | undefined>;
  /** One guarded write at a time per live PTY: two chats must not interleave composer input. */
  readonly #sends = new WeakMap<object, SerialQueue>();

  constructor(options: TerminalChatServiceOptions) {
    this.#terminals = options.terminals;
    this.#target = (sessionId) => options.target(sessionId);
    this.#watchTargets = (sessionId, signal) => options.watchTargets(sessionId, signal);
  }

  async *watch(
    sessionId: string,
    _after: number | undefined,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<ChatStreamMessage> {
    // Each attach reads the native conversation into a fresh timeline, so a client cursor from a
    // previous attach cannot index this one; every watch starts with a snapshot.
    // oxlint-disable-next-line no-unmodified-loop-condition -- `aborted` flips from the signal
    while (signal?.aborted !== true) {
      const target = this.#target(sessionId);
      if (target === undefined) throw new Error(`session ${sessionId} does not exist`);
      if (target.kind === "unavailable") {
        yield noticeSnapshot(target.message);
        // oxlint-disable-next-line no-await-in-loop -- wait for the reason to change, not poll
        if (!(await this.#waitForOtherTarget(sessionId, target, signal))) return;
        continue;
      }
      const reader = new OpenCodeTerminalReader({
        server: target.server,
        sessionId: target.conversationId,
        timeline: new ChatTimeline(0),
        onInvalidated: () => stop.abort(),
      });
      const stop = new AbortController();
      const abort = () => stop.abort();
      signal?.addEventListener("abort", abort);
      const changed = this.#stopOnTargetChange(sessionId, target, stop);
      reader.start();
      try {
        // oxlint-disable-next-line no-await-in-loop -- the conversation must be read before its stream
        await Promise.race([reader.whenReady(), untilAborted(stop.signal)]);
        if (stop.signal.aborted) return;
        reader.timeline.setState({ terminalBinding: target.binding });
        yield* reader.timeline.watch(undefined, stop.signal);
      } catch (error) {
        if (stop.signal.aborted) return;
        yield noticeSnapshot(
          `The conversation could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        stop.abort();
        signal?.removeEventListener("abort", abort);
        reader.close();
        // oxlint-disable-next-line no-await-in-loop -- the identity watcher must be gone before the next pass
        await changed;
      }
      if (signal?.aborted) return;
      if (sameTarget(this.#target(sessionId), target)) return;
      // Do not leave the previous conversation visible while the new one hydrates. The empty
      // snapshot also carries no binding, so a send cannot target the old conversation.
      yield loadingSnapshot();
    }
  }

  async send(sessionId: string, text: string, binding: string): Promise<void> {
    if (text.trim() === "") throw new TerminalChatRefusalError("The message is empty.");
    const textRefusal = terminalChatTextRefusal(text);
    if (textRefusal !== undefined) throw new TerminalChatRefusalError(textRefusal);
    const target = this.#requireAvailable(sessionId, binding);
    const terminal = this.#terminals.get(target.terminalId);
    if (terminal === undefined || terminal.info.exit !== null)
      throw new TerminalChatRefusalError("The terminal is no longer running; use the terminal.");
    return this.#queueFor(terminal).run(() =>
      this.#guardedSend(sessionId, text, binding, target, terminal),
    );
  }

  #queueFor(terminal: object): SerialQueue {
    const existing = this.#sends.get(terminal);
    if (existing !== undefined) return existing;
    const queue = new SerialQueue();
    this.#sends.set(terminal, queue);
    return queue;
  }

  async #guardedSend(
    sessionId: string,
    text: string,
    binding: string,
    expected: Extract<TerminalChatTarget, { kind: "available" }>,
    terminal: NonNullable<ReturnType<TerminalRegistry["get"]>>,
  ): Promise<void> {
    if (terminal.info.exit !== null)
      throw new TerminalChatRefusalError("The terminal is no longer running; use the terminal.");
    // The pending-request read comes before the final screen read: anything that arrives while
    // this await runs is still visible to the screen check that follows.
    const pending = await this.#pendingInput(expected);
    if (pending === null)
      throw new TerminalChatRefusalError(
        "The terminal's input state could not be confirmed; the message was not sent.",
      );
    if (pending)
      throw new TerminalChatRefusalError(
        "The terminal is waiting for input; the message was not sent. Continue in the terminal.",
      );
    const screen = await terminal.screen();
    if (screen === null)
      throw new TerminalChatRefusalError(
        "The terminal screen could not be read; the message was not sent.",
      );
    const prompt = classifyTerminalPrompt(screen);
    if (prompt.state === "draft")
      throw new TerminalChatRefusalError(
        "The terminal has unsent input; the message was not sent and is still in chat.",
      );
    if (prompt.state === "unknown")
      throw new TerminalChatRefusalError(
        "The terminal screen is not a recognized OpenCode prompt; the message was not sent.",
      );
    const capacity = prompt.composer.contentEnd - prompt.composer.contentStart + 1;
    // A paste is the only way a newline, a tab or a wrapping row reaches the composer without
    // being read as keys, so a TUI that did not ask for `?2004` cannot take one. The mode comes
    // from the same screen as the geometry; a change after it is outside this bounded check.
    const usePaste = screen.bracketedPaste;
    if (!usePaste && needsBracketedPaste(text, capacity))
      throw new TerminalChatRefusalError(
        "The terminal does not accept pasted input; the message was not sent and is still in chat. Use the terminal.",
      );
    // Identity is read again immediately before the first byte. There is still a race between
    // this read, the plugin's next route report and the write; the probe measured route only by
    // polling, so this is a bounded check, not an atomic guarantee of the target.
    this.#requireAvailable(sessionId, binding);
    try {
      terminal.write(
        new TextEncoder().encode(usePaste ? `\x1b[200~${normalizePasteText(text)}\x1b[201~` : text),
      );
    } catch {
      throw new TerminalChatRefusalError(
        "The terminal no longer accepts input; the message may not have arrived and is still in chat.",
        { uncertain: true },
      );
    }
    if (!(await this.#waitForTyped(terminal, text, prompt.composer, usePaste)))
      throw new TerminalChatRefusalError(
        "Corral did not press Enter. The text may already be in the terminal composer; the chat copy is kept.",
        { uncertain: true },
      );
    const pendingAfter = await this.#pendingInput(expected);
    if (pendingAfter !== false)
      throw new TerminalChatRefusalError(
        "The terminal's input state changed after typing. Corral did not press Enter; the text may be in the terminal composer and the chat copy is kept.",
        { uncertain: true },
      );
    const finalScreen = await terminal.screen();
    if (
      finalScreen === null ||
      !composerHoldsText(finalScreen, prompt.composer, text, { paste: usePaste })
    )
      throw new TerminalChatRefusalError(
        "The terminal input changed after typing. Corral did not press Enter; the text may be in the terminal composer and the chat copy is kept.",
        { uncertain: true },
      );
    // The echo wait is the longest window in which the TUI can navigate. Check once more before
    // the only Enter Corral writes; a mismatch leaves the typed text in the terminal composer.
    const afterTyping = this.#target(sessionId);
    if (afterTyping?.kind !== "available" || afterTyping.binding !== binding)
      throw new TerminalChatRefusalError(
        "The terminal's conversation changed after typing. Corral did not press Enter; the text may be in the terminal composer and the chat copy is kept.",
        { uncertain: true },
      );
    try {
      terminal.write(new Uint8Array([0x0d]));
    } catch {
      throw new TerminalChatRefusalError(
        "The message may not have been submitted; check the conversation before sending again.",
        { uncertain: true },
      );
    }
  }

  #requireAvailable(
    sessionId: string,
    binding: string,
  ): Extract<TerminalChatTarget, { kind: "available" }> {
    const target = this.#target(sessionId);
    if (target === undefined) throw new TerminalChatRefusalError("The session does not exist.");
    if (target.kind === "unavailable") throw new TerminalChatRefusalError(target.message);
    if (target.binding !== binding)
      throw new TerminalChatRefusalError(
        "This chat no longer shows the terminal's current conversation; the message was not sent and is still in chat.",
      );
    return target;
  }

  /**
   * A form or permission in this conversation blocks input in the TUI. Read it at send time, not
   * only in the reader, so a stale/absent reader cannot make a blocked terminal look writable.
   * `null` means the state could not be established and the send is refused.
   */
  async #pendingInput(
    target: Extract<TerminalChatTarget, { kind: "available" }>,
  ): Promise<boolean | null> {
    try {
      return await readOpenCodePending(
        target.server,
        target.conversationId,
        AbortSignal.timeout(2000),
      );
    } catch {
      return null;
    }
  }

  async #waitForTyped(
    terminal: {
      screen(): Promise<TerminalScreen | null>;
    },
    text: string,
    composer: TerminalComposerGeometry,
    paste: boolean,
  ): Promise<boolean> {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const screen = await terminal.screen();
      if (screen !== null && composerHoldsText(screen, composer, text, { paste })) return true;
      // oxlint-disable-next-line no-await-in-loop -- observe the TUI echo settle before Enter
      await delay(20);
    }
    return false;
  }

  async #waitForOtherTarget(
    sessionId: string,
    target: TerminalChatTarget,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    for await (const next of this.#watchTargets(sessionId, signal)) {
      if (!sameTarget(next, target)) return true;
    }
    return false;
  }

  /** Aborts the reader's stream when the terminal's route or process changes under it. */
  async #stopOnTargetChange(
    sessionId: string,
    expected: TerminalChatTarget,
    stop: AbortController,
  ): Promise<void> {
    for await (const next of this.#watchTargets(sessionId, stop.signal)) {
      if (sameTarget(next, expected)) continue;
      stop.abort();
      return;
    }
  }
}

function sameTarget(a: TerminalChatTarget | undefined, b: TerminalChatTarget): boolean {
  if (a === undefined || a.kind !== b.kind) return false;
  if (a.kind === "unavailable") return b.kind === "unavailable" && a.message === b.message;
  if (b.kind !== "available") return false;
  return (
    a.terminalId === b.terminalId &&
    a.conversationId === b.conversationId &&
    a.server.url === b.server.url &&
    a.binding === b.binding
  );
}

function noticeSnapshot(message: string): ChatStreamMessage {
  const item: ChatNotice = { kind: "notice", id: "terminal-chat:unavailable", text: message };
  return {
    type: "snapshot",
    snapshot: {
      epoch: "terminal-chat",
      sequence: 0,
      state: { ...emptyChatState(), terminalBinding: null },
      items: [{ seq: 1, item }],
      hasOlder: false,
      oldestSeq: 1,
      subagents: [],
    },
  };
}

/** Replaces the previous conversation at once while the new target is being read. */
function loadingSnapshot(): ChatStreamMessage {
  const item: ChatNotice = {
    kind: "notice",
    id: "terminal-chat:loading",
    text: "Loading the terminal's conversation…",
  };
  return {
    type: "snapshot",
    snapshot: {
      epoch: "terminal-chat",
      sequence: 0,
      state: { ...emptyChatState(), terminalBinding: null },
      items: [{ seq: 1, item }],
      hasOlder: false,
      oldestSeq: 1,
      subagents: [],
    },
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)).unref());
}

/** Resolves when the signal aborts; lets a watch stop waiting for a reader that never attached. */
function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}
