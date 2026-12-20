import type {
  AgentCommandItem,
  ChatAnswer,
  ChatAttachmentRef,
  ChatDiff,
  ChatModel,
  ChatModelRef,
  ChatRequestKind,
  ChatToolCall,
  ChatToolStatus,
  ChatUserRequest,
} from "@corral/protocol/chat";
import type { ReviewCommentRecord } from "@corral/protocol/composer-context";
import type { AgentState } from "@corral/protocol/rpc";
import type { ChatSendTiming, ChatTimeline } from "./timeline.ts";

/** What the driver has to do after an ACP update: run a dialog timer, or report status. */
export type AcpAction =
  | { type: "dialog-opened"; itemId: string; expiresAt: number }
  | { type: "dialog-closed"; itemId: string }
  | {
      type: "status";
      state: AgentState;
      kind?: "permission" | "question";
      message?: string;
    };

export interface AcpProjectionOptions {
  /** Epoch milliseconds; injectable so a test can pin a dialog's deadline. */
  now(): number;
  /** How long a pending permission request waits before the server stops waiting. */
  dialogTimeoutMs: number;
  /** Called after `available_commands_update` replaces the session's advertised commands. */
  onCommands?: ((commands: readonly AgentCommandItem[]) => void) | undefined;
}

/** One select option of an ACP session config option, flattened out of a group. */
interface AcpConfigValue {
  value: string;
  name: string;
}

interface AcpConfigOption {
  id: string;
  category: string | undefined;
  type: string;
  currentValue: string | undefined;
  values: AcpConfigValue[];
}

interface PendingPermission {
  requestId: string;
  options: { optionId: string; name: string; kind: string }[];
  resolve: (result: unknown) => void;
}

const CANCELLED = { outcome: { outcome: "cancelled" } } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === "string" ? value : undefined;
}

function numberField(record: Record<string, unknown>, field: string): number | undefined {
  const value = record[field];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordsField(record: Record<string, unknown>, field: string): Record<string, unknown>[] {
  const value = record[field];
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function objectField(
  record: Record<string, unknown>,
  field: string,
): Record<string, unknown> | undefined {
  const value = record[field];
  return isRecord(value) ? value : undefined;
}

/**
 * One ACP session config option as read from `session/new`, `session/load`,
 * `session/set_config_option` or a `config_option_update`. The ACP schema names the field `id`;
 * an older agent build sends `configId`, so both are accepted. Grouped selects are flattened:
 * Corral's model picker has one list.
 */
export function parseConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const options: AcpConfigOption[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = stringField(entry, "id") ?? stringField(entry, "configId");
    const type = stringField(entry, "type");
    if (id === undefined || type === undefined) continue;
    const values: AcpConfigValue[] = [];
    const rawValues = Array.isArray(entry["options"]) ? entry["options"] : [];
    for (const candidate of rawValues) {
      if (!isRecord(candidate)) continue;
      if (Array.isArray(candidate["options"])) {
        // A grouped select: `{ group, name, options }`.
        for (const groupedValue of candidate["options"] as unknown[]) {
          if (!isRecord(groupedValue)) continue;
          const offer = stringField(groupedValue, "value");
          if (offer === undefined) continue;
          values.push({ value: offer, name: stringField(groupedValue, "name") ?? offer });
        }
        continue;
      }
      const offer = stringField(candidate, "value");
      if (offer === undefined) continue;
      values.push({ value: offer, name: stringField(candidate, "name") ?? offer });
    }
    options.push({
      id,
      category: stringField(entry, "category") ?? undefined,
      type,
      currentValue: stringField(entry, "currentValue"),
      values,
    });
  }
  return options;
}

/** The model selector; ACP also accepts an unlabelled option whose id is `model`. */
export function modelConfigOption(
  options: readonly AcpConfigOption[],
): AcpConfigOption | undefined {
  return options.find(
    (option) => option.type === "select" && (option.category === "model" || option.id === "model"),
  );
}

/** The thought-level selector, when the agent offers one. */
export function thoughtConfigOption(
  options: readonly AcpConfigOption[],
): AcpConfigOption | undefined {
  return options.find(
    (option) =>
      option.type === "select" &&
      (option.category === "thought_level" || option.id === "thought_level"),
  );
}

/** A unified diff for one ACP `diff` content entry, or `null` when the change is too large. */
export function unifiedDiff(
  path: string,
  oldText: string | null | undefined,
  newText: string,
): string {
  const before = splitLines(oldText ?? "");
  const after = splitLines(newText);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start])
    start += 1;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const oldMiddle = before.slice(start, oldEnd);
  const newMiddle = after.slice(start, newEnd);
  const lines =
    oldMiddle.length * newMiddle.length <= 1_000_000
      ? lcsLines(oldMiddle, newMiddle)
      : [...oldMiddle.map((line) => `-${line}`), ...newMiddle.map((line) => `+${line}`)];
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${oldMiddle.length === 0 ? 0 : start + 1},${oldMiddle.length} +${
      newMiddle.length === 0 ? 0 : start + 1
    },${newMiddle.length} @@`,
    ...lines,
    "",
  ].join("\n");
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\n$/, "").split("\n");
}

function lcsLines(before: readonly string[], after: readonly string[]): string[] {
  const height = before.length + 1;
  const width = after.length + 1;
  const lengths = Array.from({ length: height }, () => new Uint32Array(width));
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      lengths[i]![j] =
        before[i] === after[j]
          ? lengths[i + 1]![j + 1]! + 1
          : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      lines.push(` ${before[i]}`);
      i += 1;
      j += 1;
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) {
      lines.push(`-${before[i]}`);
      i += 1;
    } else {
      lines.push(`+${after[j]}`);
      j += 1;
    }
  }
  while (i < before.length) lines.push(`-${before[i++]}`);
  while (j < after.length) lines.push(`+${after[j++]}`);
  return lines;
}

function toolStatus(value: string | undefined): ChatToolStatus {
  if (value === "completed") return "done";
  if (value === "failed") return "error";
  return "running";
}

function diffOf(content: readonly unknown[]): ChatDiff | null {
  for (const entry of content) {
    if (!isRecord(entry) || entry["type"] !== "diff") continue;
    const path = stringField(entry, "path");
    const next = stringField(entry, "newText");
    if (path === undefined || next === undefined) continue;
    return {
      path,
      text: unifiedDiff(path, stringField(entry, "oldText"), next),
    };
  }
  return null;
}

function outputOf(update: Record<string, unknown>): string | null {
  const texts: string[] = [];
  for (const entry of recordsField(update, "content")) {
    if (entry["type"] !== "content") continue;
    const content = objectField(entry, "content");
    const text = content === undefined ? undefined : stringField(content, "text");
    if (text !== undefined) texts.push(text);
  }
  if (texts.length > 0) return texts.join("\n");
  const raw = update["rawOutput"];
  if (typeof raw === "string") return raw === "" ? null : raw;
  if (raw === undefined || raw === null) return null;
  return JSON.stringify(raw);
}

function argumentsOf(update: Record<string, unknown>): string {
  const raw = update["rawInput"];
  if (raw === undefined || raw === null) return "";
  return typeof raw === "string" ? raw : JSON.stringify(raw);
}

function requestKind(): ChatRequestKind {
  return "select";
}

/**
 * Turns ACP `session/update` notifications and permission requests into Corral's chat contract.
 *
 * The mapping keeps ACP's own identity where the contract has a stable row: a tool call is one
 * `tool-<toolCallId>` item that later updates replace, and an assistant message follows its
 * `messageId` so a second message in one turn is a second item. History replay from
 * `session/load` uses the same mapping under `beginHistory`, which is what lets a fresh server
 * rebuild a conversation it never persisted. Pure apart from the timeline it writes.
 */
export class AcpProjection {
  readonly #timeline: ChatTimeline;
  readonly #now: () => number;
  readonly #dialogTimeoutMs: number;
  readonly #onCommands: ((commands: readonly AgentCommandItem[]) => void) | undefined;
  readonly #permissions = new Map<string, PendingPermission>();
  #nextId: number;
  #importingHistory = false;
  #importHistoryItems = false;
  #historySawUser = false;
  #historyUser: { key: string; itemId: string } | undefined;
  #assistant: { key: string; itemId: string } | undefined;
  #reasoning: { key: string; itemId: string } | undefined;
  #configs: AcpConfigOption[] = [];
  #commands: AgentCommandItem[] = [];

  constructor(timeline: ChatTimeline, options: AcpProjectionOptions) {
    this.#timeline = timeline;
    this.#now = () => options.now();
    this.#dialogTimeoutMs = options.dialogTimeoutMs;
    this.#onCommands = options.onCommands;
    // Seed from the persisted sequence floor so a resumed run never collides with stored ids.
    this.#nextId = Math.max(0, timeline.nextSeq - 1);
  }

  /** The ACP session's current model and thought-level options. */
  get configs(): readonly AcpConfigOption[] {
    return this.#configs;
  }

  /** The ACP session's latest advertised slash commands. */
  get commands(): readonly AgentCommandItem[] {
    return this.#commands;
  }

  /** The item ids of the permission requests still waiting for an answer, oldest first. */
  get pendingRequests(): string[] {
    return [...this.#permissions.keys()];
  }

  userMessage(
    text: string,
    attachments?: readonly ChatAttachmentRef[],
    timing?: ChatSendTiming,
    reviewComments?: readonly ReviewCommentRecord[],
  ): string {
    const id = `user-${(this.#nextId += 1)}`;
    this.#timeline.put({
      kind: "user-message",
      ...timing,
      id,
      text,
      ...(attachments === undefined || attachments.length === 0
        ? {}
        : { attachments: [...attachments] }),
      ...(reviewComments === undefined || reviewComments.length === 0
        ? {}
        : { reviewComments: [...reviewComments] }),
    });
    return id;
  }

  /** A new turn starts: ACP's next message is not a continuation of the previous one. */
  beginTurn(): void {
    this.#assistant = undefined;
    this.#reasoning = undefined;
  }

  /**
   * `session/load` replays the native conversation as ordinary updates. When the scope already
   * has persisted items the replay must not duplicate them, so only the turn-history decision is
   * read from it: whether a user message already exists.
   */
  beginHistory(importItems: boolean): void {
    this.#importingHistory = true;
    this.#importHistoryItems = importItems;
    this.#historySawUser = false;
    this.#historyUser = undefined;
    this.#assistant = undefined;
    this.#reasoning = undefined;
  }

  endHistory(): void {
    this.#importingHistory = false;
    this.#importHistoryItems = false;
    this.#historyUser = undefined;
    this.#assistant = undefined;
    this.#reasoning = undefined;
  }

  /** Whether the replayed conversation had a user message, so its first prompt was already sent. */
  get historySawUser(): boolean {
    return this.#historySawUser;
  }

  /** Applies one `session/update` payload (the `update` object, not the notification). */
  apply(update: Record<string, unknown>): AcpAction[] {
    switch (stringField(update, "sessionUpdate")) {
      case "agent_message_chunk":
        return this.#chunk(update, "assistant");
      case "agent_thought_chunk":
        return this.#chunk(update, "reasoning");
      case "user_message_chunk":
        if (this.#importingHistory) this.#historyUserChunk(update);
        return [];
      case "tool_call":
      case "tool_call_update":
        this.#toolCall(update);
        return [];
      case "config_option_update":
        this.loadModelState(update["configOptions"]);
        return [];
      case "usage_update":
        this.#usage(update);
        return [];
      case "available_commands_update":
        this.#availableCommands(update);
        return [];
      case "notice": {
        const text =
          stringField(update, "description") ??
          stringField(update, "title") ??
          stringField(update, "message");
        if (text !== undefined) this.#notice(text);
        return [];
      }
      default:
        // Plans, modes, session metadata, compaction and subagent updates have no item
        // in this contract; they are dropped rather than guessed at.
        return [];
    }
  }

  /** What `session/new`, `session/load` or `session/set_config_option` reported for the session. */
  loadModelState(value: unknown): void {
    this.#configs = parseConfigOptions(value);
    const model = modelConfigOption(this.#configs);
    const thought = thoughtConfigOption(this.#configs);
    const levels = thought?.values.map((entry) => entry.value) ?? [];
    const models: ChatModel[] = (model?.values ?? []).map((entry) => {
      const item: ChatModel = { provider: null, id: entry.value, name: entry.name };
      if (thought !== undefined && levels.length > 0) item.reasoningLevels = [...levels];
      return item;
    });
    const currentId = model?.currentValue;
    if (currentId !== undefined && !models.some((entry) => entry.id === currentId)) {
      const listed = model?.values.find((entry) => entry.value === currentId);
      models.push({
        provider: null,
        id: currentId,
        name: listed?.name ?? currentId,
        ...(thought === undefined || levels.length === 0 ? {} : { reasoningLevels: [...levels] }),
      });
    }
    this.#timeline.setState({
      models,
      model:
        currentId === undefined
          ? null
          : {
              provider: null,
              id: currentId,
              name: models.find((entry) => entry.id === currentId)?.name ?? currentId,
            },
      reasoning: thought?.currentValue ?? null,
      reasoningLevels: levels,
      reasoningStatus: "ready",
    });
  }

  /** The model selector's id, for `session/set_config_option`. */
  modelConfigId(): string | undefined {
    return modelConfigOption(this.#configs)?.id;
  }

  /** The thought-level selector's id, for `session/set_config_option`. */
  thoughtConfigId(): string | undefined {
    return thoughtConfigOption(this.#configs)?.id;
  }

  offeredModels(): string[] {
    return modelConfigOption(this.#configs)?.values.map((entry) => entry.value) ?? [];
  }

  offeredLevels(): string[] {
    return thoughtConfigOption(this.#configs)?.values.map((entry) => entry.value) ?? [];
  }

  /** A permission request as a `select` user request; its result is JSON-RPC's response. */
  permissionRequest(
    requestId: string,
    params: unknown,
  ): { itemId: string; expiresAt: number; response: Promise<unknown> } | undefined {
    if (!isRecord(params) || !isRecord(params["toolCall"])) return undefined;
    const rawOptions = Array.isArray(params["options"]) ? params["options"] : [];
    const options = rawOptions.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const optionId = stringField(entry, "optionId");
      if (optionId === undefined) return [];
      return [
        {
          optionId,
          name: stringField(entry, "name") ?? optionId,
          kind: stringField(entry, "kind") ?? "",
        },
      ];
    });
    if (options.length === 0) return undefined;
    const title = stringField(params["toolCall"], "title") ?? requestId;
    const itemId = `request-${requestId}`;
    const expiresAt = this.#now() + this.#dialogTimeoutMs;
    const response = Promise.withResolvers<unknown>();
    this.#permissions.set(itemId, { requestId, options, resolve: response.resolve });
    const item: ChatUserRequest = {
      kind: "user-request",
      id: itemId,
      request: requestKind(),
      category: "permission",
      target: title,
      scope: "session",
      title,
      body: null,
      options: options.map((option) => {
        const role =
          option.kind === "allow_once"
            ? ("primary" as const)
            : option.kind === "allow_always"
              ? ("session" as const)
              : option.kind === "reject_once" || option.kind === "reject_always"
                ? ("destructive" as const)
                : undefined;
        return role === undefined
          ? { value: option.optionId, label: option.name }
          : { value: option.optionId, label: option.name, role };
      }),
      placeholder: null,
      prefill: null,
      expiresAt,
      status: "pending",
    };
    this.#timeline.put(item);
    return { itemId, expiresAt, response: response.promise };
  }

  /** Answers a pending permission request and returns whether the item was one. */
  respond(itemId: string, value: ChatAnswer): boolean {
    const pending = this.#permissions.get(itemId);
    const item = this.#timeline.item(itemId);
    if (pending === undefined || item === undefined || item.kind !== "user-request") return false;
    this.#permissions.delete(itemId);
    this.#timeline.put({
      ...item,
      status: value === null ? "dismissed" : "answered",
      answer: value,
    });
    const optionId = this.#optionFor(pending, value);
    pending.resolve(
      optionId === undefined ? CANCELLED : { outcome: { outcome: "selected", optionId } },
    );
    return true;
  }

  /** Stops waiting for a permission request; its JSON-RPC answer is `cancelled`. */
  expire(itemId: string): string | undefined {
    const pending = this.#permissions.get(itemId);
    const item = this.#timeline.item(itemId);
    if (pending === undefined) return undefined;
    this.#permissions.delete(itemId);
    if (item !== undefined && item.kind === "user-request") {
      this.#timeline.put({ ...item, status: "expired" });
    }
    pending.resolve(CANCELLED);
    return pending.requestId;
  }

  /** Expires every pending request; the agent must not stay blocked on one. */
  expireAll(): string[] {
    const ids: string[] = [];
    for (const itemId of this.#permissions.keys()) {
      const requestId = this.expire(itemId);
      if (requestId !== undefined) ids.push(requestId);
    }
    return ids;
  }

  /** The turn ended: stop streaming, close any leftover request, report the agent's outcome. */
  settle(stopReason: string): AcpAction[] {
    const actions: AcpAction[] = [];
    for (const itemId of this.#permissions.keys()) {
      this.expire(itemId);
      actions.push({ type: "dialog-closed", itemId });
    }
    this.#stopStreaming(stopReason !== "cancelled" && stopReason !== "refusal");
    this.#assistant = undefined;
    this.#reasoning = undefined;
    if (stopReason === "cancelled") {
      this.#timeline.setState({ turn: "aborted" });
      actions.push({ type: "status", state: "idle" });
      return actions;
    }
    if (stopReason === "refusal") {
      this.#error("The agent refused to continue the turn.");
      this.#timeline.setState({ turn: "error" });
      actions.push({ type: "status", state: "error" });
      return actions;
    }
    this.#timeline.setState({ turn: "settled" });
    actions.push({ type: "status", state: "done" });
    return actions;
  }

  /** A command the agent refused: one visible error, the frontend itself stays alive. */
  rejectedCommand(reason: string): void {
    this.#error(reason);
  }

  /** Ends the frontend's part of the chat, leaving no item pretending to stream. */
  fail(reason: string): void {
    this.expireAll();
    this.#stopStreaming();
    this.#error(reason);
    this.#timeline.setState({ turn: "error" });
  }

  #chunk(update: Record<string, unknown>, kind: "assistant" | "reasoning"): AcpAction[] {
    const content = objectField(update, "content");
    const text = content === undefined ? undefined : stringField(content, "text");
    if (text === undefined) return [];
    if (this.#importingHistory && !this.#importHistoryItems) return [];
    const key = stringField(update, "messageId") ?? kind;
    const itemId = this.#chunkItem(kind, key);
    if (this.#importingHistory) {
      const item = this.#timeline.item(itemId);
      if (item !== undefined && (item.kind === "assistant-message" || item.kind === "reasoning")) {
        this.#timeline.put({ ...item, text: item.text + text, streaming: false });
        return [];
      }
    }
    this.#timeline.appendText(itemId, text);
    return [];
  }

  #chunkItem(kind: "assistant" | "reasoning", key: string): string {
    const current = kind === "assistant" ? this.#assistant : this.#reasoning;
    if (current?.key === key) return current.itemId;
    const itemId = `${kind === "assistant" ? "text" : "thinking"}-${(this.#nextId += 1)}`;
    const state = { key, itemId };
    if (kind === "assistant") {
      this.#assistant = state;
      this.#timeline.put({
        kind: "assistant-message",
        id: itemId,
        text: "",
        streaming: !this.#importingHistory,
      });
    } else {
      this.#reasoning = state;
      this.#timeline.put({
        kind: "reasoning",
        id: itemId,
        text: "",
        streaming: !this.#importingHistory,
      });
    }
    return itemId;
  }

  #historyUserChunk(update: Record<string, unknown>): void {
    const content = objectField(update, "content");
    const text = content === undefined ? undefined : stringField(content, "text");
    if (text === undefined) return;
    this.#historySawUser = true;
    if (!this.#importHistoryItems) return;
    const key = stringField(update, "messageId") ?? "user";
    if (this.#historyUser?.key !== key) {
      this.#historyUser = { key, itemId: `h-${(this.#nextId += 1)}` };
      this.#timeline.put({ kind: "user-message", id: this.#historyUser.itemId, text });
      return;
    }
    const item = this.#timeline.item(this.#historyUser.itemId);
    if (item !== undefined && item.kind === "user-message") {
      this.#timeline.put({ ...item, text: item.text + text });
    }
  }

  #toolCall(update: Record<string, unknown>): void {
    const toolCallId = stringField(update, "toolCallId");
    if (toolCallId === undefined) return;
    const itemId = `tool-${toolCallId}`;
    const existing = this.#timeline.item(itemId);
    const previous = existing?.kind === "tool-call" ? existing : undefined;
    const name =
      stringField(update, "name") ?? stringField(update, "title") ?? previous?.name ?? "tool";
    const statusValue = stringField(update, "status");
    const item: ChatToolCall = {
      kind: "tool-call",
      id: itemId,
      name,
      arguments: argumentsOf(update) || (previous?.arguments ?? ""),
      status: statusValue === undefined ? (previous?.status ?? "running") : toolStatus(statusValue),
      output: outputOf(update) ?? previous?.output ?? null,
      diff: diffOf(recordsField(update, "content")) ?? previous?.diff ?? null,
    };
    this.#timeline.put(item);
  }

  #usage(update: Record<string, unknown>): void {
    const used = numberField(update, "used");
    const size = numberField(update, "size");
    if (used === undefined) return;
    this.#timeline.setState({ context: { usedTokens: used, maxTokens: size ?? null } });
  }

  #availableCommands(update: Record<string, unknown>): void {
    const raw = Array.isArray(update["availableCommands"]) ? update["availableCommands"] : [];
    const commands: AgentCommandItem[] = [];
    const seen = new Set<string>();
    for (const entry of raw) {
      if (!isRecord(entry)) continue;
      const name = stringField(entry, "name")?.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const description = stringField(entry, "description")?.trim();
      const input = objectField(entry, "input");
      const argumentHint = input === undefined ? undefined : stringField(input, "hint")?.trim();
      commands.push({
        name,
        ...(description ? { description } : {}),
        ...(argumentHint ? { argumentHint } : {}),
      });
    }
    this.#commands = commands;
    this.#timeline.setState({ commands });
    this.#onCommands?.(commands);
  }

  #optionFor(pending: PendingPermission, value: ChatAnswer): string | undefined {
    if (value === null) return undefined;
    if (typeof value === "boolean") {
      const wanted = value ? "allow" : "reject";
      const option = pending.options.find((entry) => entry.kind.startsWith(wanted));
      return option?.optionId;
    }
    const exact = pending.options.find((entry) => entry.optionId === value);
    if (exact !== undefined) return exact.optionId;
    const labelled = pending.options.filter((entry) => entry.name === value);
    return labelled.length === 1 ? labelled[0]?.optionId : undefined;
  }

  #stopStreaming(completed = false): void {
    for (const { item } of this.#timeline.snapshot().items) {
      if ((item.kind === "assistant-message" || item.kind === "reasoning") && item.streaming) {
        if (completed && item.kind === "assistant-message" && item.id === this.#assistant?.itemId)
          this.#timeline.putFinal(item);
        else this.#timeline.put({ ...item, streaming: false });
      }
    }
  }

  #notice(text: string): void {
    this.#timeline.put({ kind: "notice", id: `notice-${(this.#nextId += 1)}`, text });
  }

  #error(text: string): void {
    this.#timeline.put({ kind: "error", id: `error-${(this.#nextId += 1)}`, text });
  }
}

/** A model ref for ACP's provider-less model ids. */
export function acpModelRef(id: string): ChatModelRef {
  return { provider: null, id };
}
