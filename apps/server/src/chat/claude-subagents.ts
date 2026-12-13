import type {
  SDKTaskNotificationMessage,
  SDKTaskStartedMessage,
  SDKTaskUpdatedMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ChatSubagentDescriptor } from "@corral/protocol/chat";
import { ClaudeProjection, type ClaudeSubagentSink } from "./claude-projection.ts";
import type { ChatSubagentHost } from "./subagent-host.ts";

type TaskFrame = SDKTaskStartedMessage | SDKTaskUpdatedMessage | SDKTaskNotificationMessage;

const STATUS: Readonly<
  Record<
    NonNullable<Extract<SDKTaskUpdatedMessage, { subtype: "task_updated" }>["patch"]["status"]>,
    ChatSubagentDescriptor["status"]
  >
> = {
  pending: "running",
  running: "running",
  completed: "completed",
  failed: "failed",
  killed: "canceled",
  paused: "running",
};

/**
 * Claude's `Task` agent lifecycle mapped onto Corral's child scopes. Only `local_agent` tasks are
 * children: a `local_bash` task is a background shell, and its output stays in the tool call that
 * spawned it. A sidechain frame names the spawning tool use, which is the child's stable id.
 */
export class ClaudeSubagentTracker implements ClaudeSubagentSink {
  readonly #host: ChatSubagentHost;
  readonly #now: () => number;
  readonly #dialogTimeoutMs: number;
  /** Task id to child id; a resumed task keeps its task id but not its tool use id. */
  readonly #byTask = new Map<string, string>();
  /** Spawning tool-use id to child id; sidechain frames and `task_*` frames name it. */
  readonly #byToolUse = new Map<string, string>();
  /** Tool ids of shells and other non-agent tasks this session must not turn into scopes. */
  readonly #ignored = new Set<string>();
  readonly #background = new Map<string, boolean>();
  readonly #projections = new Map<string, ClaudeProjection>();

  constructor(host: ChatSubagentHost, options: { now: () => number; dialogTimeoutMs: number }) {
    this.#host = host;
    this.#now = options.now;
    this.#dialogTimeoutMs = options.dialogTimeoutMs;
  }

  task(message: TaskFrame): boolean {
    if (message.subtype === "task_started") return this.#started(message);
    if (message.subtype === "task_updated") return this.#updated(message);
    return this.#notification(message);
  }

  child(toolUseId: string, model?: string): ClaudeProjection | undefined {
    if (this.#ignored.has(toolUseId)) return undefined;
    const id =
      this.#byToolUse.get(toolUseId) ?? this.#byTask.get(toolUseId) ?? `claude:${toolUseId}`;
    const known = this.#projections.get(id);
    if (known !== undefined) {
      if (model && this.#host.descriptor(id)?.model !== model) this.#host.update(id, { model });
      return known;
    }
    // A rebuilt transcript can carry a sidechain whose task frames are not in it. The spawning
    // tool use is still a stable child identity, so it becomes a descriptor with no title.
    const timeline = this.#host.open({
      id,
      kind: "claude",
      toolCallId: toolUseId,
      model: model ?? null,
      title: null,
      subtitle: null,
      status: "running",
    });
    this.#byToolUse.set(toolUseId, id);
    const projection = new ClaudeProjection(timeline, {
      now: this.#now,
      dialogTimeoutMs: this.#dialogTimeoutMs,
      subagents: this,
      ownerToolUseId: toolUseId,
    });
    this.#projections.set(id, projection);
    return projection;
  }

  /** Called when the main turn ends: a foreground child cannot outlive it. */
  cancelForeground(): void {
    for (const descriptor of this.#host.list()) {
      if (descriptor.status !== "running" && descriptor.status !== "waiting") continue;
      // A Corral-managed child (#407) is Corral's, not the Claude turn's, to cancel.
      if (descriptor.origin !== "provider_native") continue;
      if (this.#background.get(descriptor.id) === true) continue;
      this.#host.finish(descriptor.id, "canceled");
    }
  }

  anyRunning(): boolean {
    return this.#host.anyRunning();
  }

  #started(message: SDKTaskStartedMessage): boolean {
    const type = message.task_type;
    if (type === "local_bash") {
      if (message.tool_use_id !== undefined) this.#ignored.add(message.tool_use_id);
      return false;
    }
    if (type !== undefined && type !== "local_agent" && message.subagent_type === undefined) {
      return false;
    }
    if (message.subagent_type === undefined && type !== "local_agent") return false;
    const known =
      message.tool_use_id === undefined ? undefined : this.#byToolUse.get(message.tool_use_id);
    const id = known ?? message.tool_use_id ?? message.task_id;
    this.#byTask.set(message.task_id, id);
    if (message.tool_use_id !== undefined) this.#byToolUse.set(message.tool_use_id, id);
    this.#background.set(id, message.is_backgrounded === true);
    const parentSubagentId =
      message.parent_task_id === undefined
        ? null
        : (this.#byTask.get(message.parent_task_id) ?? null);
    const timeline = this.#host.open({
      id,
      parentSubagentId,
      kind: "claude",
      toolCallId: message.tool_use_id ?? null,
      model: "model" in message && typeof message.model === "string" ? message.model : null,
      title: message.subagent_type ?? null,
      subtitle: message.description,
      status: "running",
    });
    if (!this.#projections.has(id)) {
      this.#projections.set(
        id,
        new ClaudeProjection(timeline, {
          now: this.#now,
          dialogTimeoutMs: this.#dialogTimeoutMs,
          subagents: this,
          ownerToolUseId: message.tool_use_id,
        }),
      );
    }
    return true;
  }

  #updated(message: SDKTaskUpdatedMessage): boolean {
    const id = this.#byTask.get(message.task_id);
    if (id === undefined) return false;
    if (message.patch.is_backgrounded !== undefined) {
      this.#background.set(id, message.patch.is_backgrounded);
    }
    const patch: Partial<ChatSubagentDescriptor> = {};
    if (message.patch.status !== undefined) patch.status = STATUS[message.patch.status];
    if (message.patch.description !== undefined) patch.subtitle = message.patch.description;
    if (Object.keys(patch).length > 0) this.#host.update(id, patch);
    return true;
  }

  #notification(message: SDKTaskNotificationMessage): boolean {
    const id =
      (message.tool_use_id === undefined ? undefined : this.#byToolUse.get(message.tool_use_id)) ??
      this.#byTask.get(message.task_id);
    if (id === undefined) return false;
    const status: ChatSubagentDescriptor["status"] =
      message.status === "completed"
        ? "completed"
        : message.status === "failed"
          ? "failed"
          : "canceled";
    this.#host.update(id, { status, resultPreview: message.summary });
    return true;
  }
}
